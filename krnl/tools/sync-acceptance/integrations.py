"""Real authority RPCs with counted, loopback-only integration responses."""

import hashlib
import hmac
import http.client
import json
from uuid import uuid4

from files_fixture import ORIGIN, PRODUCT, arm_product, configured_link
from hosted import fixture
from support import H1, eventually, provision_seam, require


API = "https://api.github.com"
REPO = "h4-fixtures/acceptance"
ISSUES = f"{API}/repos/{REPO}/issues?state=open&sort=created&direction=asc&per_page=100&page=1"
TITLE = "Imported exactly once from the H4 fixture"


def reply(method, url, body, **options):
    return {"method": method, "url": url, "status": 200, "body": body, **options}


def github_routes():
    return [
        reply("POST", "https://github.com/login/device/code", {
            "device_code": "h4-synthetic-device-code", "user_code": "AB12-CD34",
            "verification_uri": "https://github.com/login/device", "expires_in": 900, "interval": 1,
        }),
        reply("POST", "https://github.com/login/oauth/access_token", {
            "access_token": "ghu_h4_fixture", "expires_in": 28_800, "refresh_token": "ghr_h4_fixture",
            "refresh_token_expires_in": 15_897_600, "token_type": "bearer",
        }),
        reply("GET", API + "/user", {"id": 42, "login": "h4-fixture"}),
        reply("GET", API + "/user/installations?per_page=100&page=1", {
            "total_count": 1, "installations": [{"id": 77, "account": {"login": "h4-fixtures", "type": "Organization"}}],
        }),
        reply("GET", API + "/user/installations/77/repositories?per_page=100&page=1", {
            "total_count": 1, "repositories": [{"id": 501, "full_name": REPO, "default_branch": "main", "private": True}],
        }),
        reply("GET", f"{API}/repos/{REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1", []),
    ]


def configure_github(harness, project, workspace):
    a, b = harness.a, harness.b

    def device(operation, **args):
        return a.request("POST", "/api/native/github", {"projectId": project,
                         "command": {"operation": operation, **args}})

    flow = device("start")
    require(flow["state"] == "waiting", "GitHub fixture did not start device authorization")
    flow_id = flow["flowId"]
    def poll(_):
        current = device("poll", id=flow_id)
        require(current["state"] != "failed", f"synthetic GitHub poll failed with {current.get('code')}")
        return current["state"] == "confirm"

    eventually("synthetic GitHub OAuth poll", poll, harness.timeout)
    require(device("confirm", id=flow_id)["state"] == "connected", "GitHub credential was not confirmed")
    linked = a.rpc("action", "github:linkRepo", {"projectId": project, "installationId": 77, "repoId": 501})
    user = b.rpc("query", "users:me")["_id"]
    member = next(row["member"]["_id"] for row in a.rpc("query", "members:list", {"workspaceId": workspace})
                  if row["member"]["userId"] == user)
    a.rpc("mutation", "members:setRole", {"memberId": member, "role": "admin"})
    # Deliver the signed promotion before asking the replica to serve the new role's pages.
    harness.flush((b, a))
    harness.wait_for_quiescence()
    return linked


def github_import_race(run):
    with run.seam(integrations=True) as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        routes = github_routes()
        fixture(a, "armOutbound", replies=routes)
        linked = configure_github(harness, project, workspace)
        seeded = {"number": 31, "title": TITLE, "body": "H4 loopback issue",
                  "labels": ["bug"], "html_url": f"https://github.com/{REPO}/issues/31",
                  "user": {"login": "h4-fixture"}, "created_at": "2026-11-20T00:00:00Z"}
        fixture(a, "armOutbound", replies=[*routes, reply("GET", ISSUES, [seeded], hold_first=True)])
        call = {"kind": "action", "path": "github:importIssues", "args": {"id": linked}, "opId": uuid4().hex}
        abandoned = http.client.HTTPConnection("127.0.0.1", b.port, timeout=harness.timeout)
        try:
            abandoned.request("POST", "/api/rpc", json.dumps({"calls": [call]}), {
                "Authorization": f"Bearer {b._token}", "Content-Type": "application/json",
            })
            eventually("first GitHub import to enter the provider", lambda _: fixture(a, "outboundCounts")[-2] == 1,
                       min(10, harness.timeout))
        finally:
            abandoned.close()
            fixture(a, "releaseOutbound")

        from authority_cases import race
        def retry(_):
            (result,) = b.request("POST", "/api/rpc", {"calls": [call]}, timeout=harness.timeout)["results"]
            if result["status"] == "error":
                run.authority_refused("github:importIssues", result.get("errorData", {}))
            return result
        first, second = race(retry, (1, 2), harness.timeout)
        require(first["status"] == "success" and second == first
                and first["value"] == {"created": 1, "skipped": 0, "more": False},
                "duplicate signed import retries disagreed with the original result")
        reads, unmatched = fixture(a, "outboundCounts")[-2:]
        require(1 <= reads <= 3 and unmatched == 0, "GitHub retries made unexpected provider calls")
        harness.flush()
        for core in (a, b):
            rows = core.rpc("query", "exports:page", {"workspaceId": workspace, "table": "issues", "cursor": None})
            require(sum(row.get("title") == TITLE for row in rows["rows"]) == 1,
                    f"{core.name} did not end with exactly one imported issue")
        return f"first HTTP reply discarded; two retries shared the same receipt and one imported row ({reads} provider reads)"


def send_merge_webhook(core, delivery, timeout):
    payload = json.dumps({
        "action": "closed", "installation": {"id": 77},
        "repository": {"id": 501, "full_name": REPO, "default_branch": "main", "private": True},
        "pull_request": {
            "number": 4, "title": "Merged H4 fixture", "body": "Signed release input",
            "html_url": f"https://github.com/{REPO}/pull/4", "user": {"login": "h4-fixture"},
            "head": {"ref": "h4", "sha": "abcdef"}, "draft": False, "merged": True,
            "merged_at": "2026-11-21T10:00:00Z", "state": "closed", "updated_at": "2026-11-21T10:00:00Z",
        },
    }).encode()
    signature = hmac.new(b"h4-local-webhook-fixture", payload, hashlib.sha256).hexdigest()
    headers = {"X-GitHub-Event": "pull_request", "X-GitHub-Delivery": delivery,
               "X-Hub-Signature-256": f"sha256={signature}"}
    connection = http.client.HTTPConnection("127.0.0.1", core.port, timeout=timeout)
    try:
        connection.request("POST", "/api/github/webhook", payload, headers)
        with connection.getresponse() as response:
            require(response.status == 200, f"synthetic webhook returned HTTP {response.status}")
            response.read()
    finally:
        connection.close()


def release_send_delete(run):
    with run.seam(integrations=True) as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        capture = reply("POST", ORIGIN + "/api/integration/krnl", {"ok": True, "data": {"id": "h4-release"}},
                        command="github.capture", hold_first=True)
        arm_product(a, *github_routes(), capture)
        linked = configure_github(harness, project, workspace)
        arm_product(b)
        configured_link(b, project)
        require(fixture(a, "outboundCounts")[0] == 1 and fixture(b, "outboundCounts") == [0, 0],
                "the replica did not send product configuration through A's pinned authority")
        harness.flush()
        b.rpc("mutation", "releaseFeeds:set", {
            "projectId": project, "githubRepoId": linked, "productId": PRODUCT, "mode": "pulls",
        }, op_id=uuid4().hex)
        # Desktop mode deliberately refuses public webhooks. Reopen the same encrypted authority
        # as a headless core. Its linked repo and release credential were committed before restart.
        harness.transport.request(a, "stop", timeout=harness.timeout)
        harness.launch_args = lambda core: () if core is a else ("--h4-memory-github",)
        harness.restart(a)
        arm_product(a, capture)
        harness.heal()
        harness.flush()
        for _ in range(2):
            send_merge_webhook(a, "h4-release-send-delete", harness.timeout)
        try:
            eventually("release capture to enter its counted provider", lambda _: fixture(a, "outboundCounts")[-2] == 1,
                       min(10, harness.timeout))
            unlink = {"projectId": project, "productId": PRODUCT}
            try:
                b.rpc("action", "whatChanged:unlink", unlink, op_id=uuid4().hex)
            except H1["RpcError"] as error:
                run.authority_refused("whatChanged:unlink", error.data)
                require(error.data.get("code") == "conflict" and "in progress" in error.data.get("message", ""),
                        f"concurrent product unlink returned an unexpected refusal: {error.data}")
            else:
                require(False, "product unlink entered the active send's authority reservation")
            a.rpc("mutation", "projects:update", {"projectId": project, "status": "archived"})
            try:
                b.rpc("mutation", "deleteForever:remove", {
                    "target": {"kind": "project", "id": project}, "confirm": "Signed project",
                }, op_id=uuid4().hex)
            except H1["RpcError"] as error:
                run.authority_refused("deleteForever:remove", error.data)
                message = error.data.get("message", "")
                require((error.data.get("code") == "conflict" and "in flight" in message)
                        or (error.data.get("code") == "bad_request" and "Unlink the project" in message),
                        f"delete while sending returned a different refusal: {error.data}")
            else:
                require(False, "replica deleted a project while the authority send was in flight")
        finally:
            fixture(a, "releaseOutbound")
        require(fixture(a, "outboundCounts")[-2:] == [1, 0], "duplicate webhook sent more than one capture")
        return "two webhook deliveries produced one held provider request; unlink and replica purge were both refused"
