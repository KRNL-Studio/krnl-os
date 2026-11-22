"""Two-core attachment retention and decrypted-envelope checks."""

import hashlib
import json
import time
from urllib.parse import urlsplit

from hosted import fixture
from support import H1, HOST, issue, provision_seam, require


ORIGIN = "https://changes.h4.test"
PRODUCT = "h4-fixture-product"
PRODUCT_SECRET = "h4-isolated-integration-credential"
DOCS_ORIGIN = "https://docs.h4.test"
DOCS_PRODUCT = "h4-fixture-docs"
DOCS_SECRET = "wt_" + "a4" * 32


def arm_product(core, *more):
    return fixture(core, "armOutbound", replies=[
        {"method": "POST", "url": ORIGIN + "/api/integration/krnl", "status": 200,
         "command": "workspace.get", "body": {"ok": True, "data": {"products": [{"id": PRODUCT, "name": "H4"}]}}},
        *more,
    ])


def configured_link(core, project):
    core.rpc("action", "whatChanged:link", {
        "projectId": project, "origin": ORIGIN, "productId": PRODUCT, "token": PRODUCT_SECRET,
    })


def docs_routes():
    return [
        {"method": "POST", "url": DOCS_ORIGIN + "/api/command", "status": 200, "command": command,
         "body": {"ok": True, "data": data}}
        for command, data in [
            ("workspace.get", {"products": [{"id": DOCS_PRODUCT, "name": "H4 Docs", "slug": DOCS_PRODUCT}]}),
            ("docs.list", {"docs": []}), ("stale.list", {"records": []}),
        ]
    ]


def secrets_in_history(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        user = b.rpc("query", "users:me")["_id"]
        member = next(row["member"]["_id"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})
                      if row["member"]["userId"] == user)
        a.rpc("mutation", "members:setRole", {"memberId": member, "role": "admin"})
        # B installs its signed promotion before A asks it to serve the widened scopes.
        harness.flush((b, a))
        harness.wait_for_quiescence()
        name = "A distinctive H4 envelope harmless form name"
        database = a.rpc("mutation", "databases:create", {
            "workspaceId": workspace, "projectId": project, "name": "Envelope evidence",
            "properties": [{"id": "title", "name": "Name", "type": "title"}],
        })
        form = a.rpc("mutation", "databaseForms:save", {
            "databaseId": database, "name": name, "defaults": {}, "thankYou": "Thanks",
            "fields": [{"propertyId": "title", "label": "Name", "help": "", "required": True}],
        })
        a.rpc("mutation", "databaseForms:publish", {"databaseId": database, "formId": form, "enabled": True})
        shown = a.rpc("query", "databaseForms:list", {"databaseId": database})
        token = next(row["token"] for row in shown if row["_id"] == form)
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        arm_product(a, *docs_routes())
        configured_link(a, project)
        a.rpc("action", "whatsTrue:link", {"projectId": project, "origin": DOCS_ORIGIN, "token": DOCS_SECRET})
        require(fixture(a, "outboundCounts") == [1, 1, 0, 0, 0],
                "product links did not each make one counted verification request")
        harness.flush((b, a))
        harness.wait_for_quiescence()

        needles = [name, PRODUCT, DOCS_PRODUCT, token, token_hash, PRODUCT_SECRET, DOCS_SECRET]
        sizes = []
        for core in (a, b):
            evidence = fixture(core, "decryptedMarkers", markers=needles)
            positives, secrets = evidence["markerBatches"][:3], evidence["markerBatches"][3:]
            require(all(positives) and evidence["mutations"] > 0,
                    f"{core.name} lacked positive form and linked-product evidence in decrypted signed batches")
            require(secrets == [0, 0, 0, 0] and evidence["localSignInBatches"] == 0
                    and evidence["protectedFieldBatches"] == 0,
                    f"{core.name} retained a secret marker in a decrypted sync envelope")
            sizes.append(evidence["batches"])
            local = fixture(core, "secretLocations", markers=needles)
            require(local["markers"][3]["privateFormPublication"] == (core is a)
                    and local["markers"][4]["privateFormPublication"] == (core is a),
                    f"{core.name} had incorrect form credential placement in its app database")
            require(local["privateProductCredentials"] == ({"docs": 1, "releases": 1} if core is a else {})
                    and local["localSignIns"] > 0 and not any(m["privateProductValue"] for m in local["markers"][5:]),
                    f"{core.name} had the wrong device-local credential rows or stored a plaintext product credential")
            for table, positive in (("databaseForms", name), ("projects", project)):
                page = core.rpc("query", "exports:page", {"workspaceId": workspace, "table": table, "cursor": None})
                exported = json.dumps(page["rows"])
                require(positive in exported, f"{core.name} returned no positive-control row from {table} export")
                require(all(value not in exported for value in needles[3:])
                        and '"credential"' not in exported and '"tokenId"' not in exported and "local|" not in exported,
                        f"{core.name} exported a credential in {table}")

        harness.restart(a)
        arm_product(a, *docs_routes())
        args = {"projectId": project, "productId": PRODUCT, "command": "workspace.get", "args": {}}
        a.rpc("action", "whatChanged:command", args)
        a.rpc("action", "whatsTrue:overview", {"projectId": project})
        require(fixture(a, "outboundCounts") == [1, 1, 1, 1, 0], "A's device-bound credentials did not work after restart")
        arm_product(b, *docs_routes())
        for path, options in (("whatChanged:command", args), ("whatsTrue:overview", {"projectId": project})):
            try:
                b.rpc("action", path, options)
            except H1["RpcError"] as error:
                require(error.data.get("code") == "not_configured", f"B returned an unexpected {path} outcome {error.data}")
            else:
                require(False, f"B used A's device-bound {path} credential")
        require(fixture(b, "outboundCounts") == [0, 0, 0, 0, 0], "B made an outbound call without a local credential")
        return f"{sizes[0]}/{sizes[1]} signed batches decrypted; A used the local sealed product credential after restart"


def offline_attachment(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        def doc(title):
            return a.rpc("mutation", "docs:create", {
                "workspaceId": workspace, "projectId": project, "title": title,
            })
        original, replacement = doc("Original attachment"), doc("Offline attachment target")
        payload = b"distinct encrypted attachment bytes" * 1000
        upload = a.request("POST", "/api/attachments/start", {
            "docId": original, "name": "sweep-race.bin", "contentType": "application/octet-stream",
            "size": len(payload), "sha256": hashlib.sha256(payload).hexdigest(),
        })
        raw = HOST["raw_request"]
        headers = {"X-Atlas-Upload-Key": upload["uploadKey"], "Authorization": f"Bearer {a._token}"}
        path = f"/api/attachments/{upload['uploadId']}"
        raw(a, "PUT", path + "/chunk/0", timeout=harness.timeout, data=payload, headers=headers)
        finished = json.loads(raw(a, "POST", path + "/finish", timeout=harness.timeout, headers=headers))
        storage = finished["storageId"]
        harness.flush()
        require(harness.transport.request(b, "fetchAttachment", storage=storage,
                peer=harness.transport.addresses[a.name], timeout=harness.timeout)["complete"],
                "B never retained the positive-control attachment bytes")
        harness.partition()
        detached = {"docId": original, "storageId": storage}
        a.rpc("mutation", "filesAccess:detach", detached)
        a.rpc("mutation", "filesAccess:attach", {
            "docId": replacement, "storageId": storage, "name": "Offline reattachment",
        })
        b.rpc("mutation", "filesAccess:detach", detached)
        require(not b.rpc("query", "filesAccess:list", {"docId": original}), "B did not remove the original claim")
        now = int(time.time() * 1000)
        for clock in (now - 60_000, now + 25 * 60 * 60_000):
            result = fixture(b, "sweepFiles", now=clock)
            require(result["released"] == 0, "sweep prematurely deleted shared bytes during the partition")
        harness.heal()
        harness.flush()
        for core in (a, b):
            require(not core.rpc("query", "filesAccess:list", {"docId": original}), "room for a stale claim after heal")
            (file,) = core.rpc("query", "filesAccess:list", {"docId": replacement})
            require(file["storageId"] == storage, "replicated replacement claim names the wrong file")
            url = urlsplit(file["url"])
            download = url.path + ("?" + url.query if url.query else "")
            require(raw(core, "GET", download, timeout=harness.timeout) == payload,
                    f"{core.name} lost attachment bytes during the offline attach/sweep race")
        return "remote sweep crossed 24 hours while offline; both APIs returned the new claim and its original bytes"
