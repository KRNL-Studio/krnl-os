"""Kill production source enrollment and verify its app rows and retry."""

from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection, HTTPException
import json
import secrets
import signal
import threading
import time

from upgrade_matrix_core import ApiError, Core, canonical, compare_sql, decode, digest, require, running
from upgrade_matrix_fixture import PAGE, file_read, ident, upload


def source_phase(probe, profile):
    query = """select
        exists(select 1 from meta where key='sync-shell/source/2'),
        exists(select 1 from meta where key='sync_capture_v2'),
        coalesce((select json_extract(value,'$.workspace') is not null from meta where key='sync-shell/settings/2'),0)
    """
    line, = probe.run(profile, query)
    _, staged, captured, settings = line.split("\t")
    return {"intent": decode(staged) == "1", "captured": decode(captured) == "1", "settings": decode(settings) == "1"}


def enrollment_delta(before, after, *, captured):
    changes = compare_sql(before, after)
    generated = 0
    grants = changes.get("grants")
    if captured and grants and grants.get("missing") == 0:
        # Retain every legacy grant and permit only additions from signed scope projection.
        generated = changes.pop("grants")["added"]
    return changes, generated


def interrupted_enrollment(case, delay_ms):
    label = f"enrollment-kill-{delay_ms}ms"
    profile = case.original.clone(case.root / label)
    workspace = case.fixture.ids["workspace"]
    attempt = Core(case.candidate, profile, case.logs / f"{label}.stderr.log", case.args.timeout, sync=True)
    sent = threading.Event()

    def enroll(port):
        connection = HTTPConnection("127.0.0.1", port, timeout=case.args.timeout)
        try:
            payload = {"action": "create", "workspaceId": workspace, "deviceName": "Source"}
            connection.request(
                "POST", "/api/sync", json.dumps(payload),
                {"Authorization": f"Bearer {attempt.token}", "Content-Type": "application/json"},
            )
            sent.set()
            with connection.getresponse() as reply:
                return f"HTTP {reply.status}"
        except (HTTPException, OSError):
            return "connection interrupted"
        finally:
            connection.close()

    try:
        attempt.start()
        attempt.control("opt_in")
        attempt.stop()
        attempt.start()
        case.probe.quiet(profile)
        before = case.enrollment_rows(profile)
        with ThreadPoolExecutor(max_workers=1) as worker:
            require(isinstance(attempt.port, int) and attempt.port > 0, "fixture has no loopback core port")
            response = worker.submit(enroll, attempt.port)
            require(sent.wait(2), "the enrollment request did not start")
            time.sleep(delay_ms / 1000)
            require(attempt.stop(kill=True) == -signal.SIGKILL, "the enrollment process was not killed")
            answer = response.result()
    finally:
        attempt.stop(kill=True)
    phase = source_phase(case.probe, profile)
    after_kill, at_kill_grants = enrollment_delta(before, case.enrollment_rows(profile), captured=phase["captured"])
    with running(case.candidate, profile, case.logs / f"{label}-retry.stderr.log", case.args.timeout,
                 sync=True) as restored:
        restored.control("create", workspaceId=workspace, deviceName="Source")
        retry_phase = source_phase(case.probe, profile)
    after_retry, retry_grants = enrollment_delta(before, case.enrollment_rows(profile), captured=retry_phase["captured"])
    case.probe.check(profile)
    return {"delay_ms": delay_ms, "request": answer, "at_kill": phase, "after_retry": retry_phase,
            "changed_at_kill": after_kill, "changed_after_retry": after_retry,
            "signed_grants_added_at_kill": at_kill_grants, "signed_grants_added_after_retry": retry_grants,
            "status": "pass" if all(retry_phase.values()) and not after_kill and not after_retry else "fail"}


def queued_run_after_enrollment(source, replica, fixture):
    require(fixture.runner is not None and "queued" in fixture.ids, "missing pre-enrollment runner fixture")
    key, name, device = fixture.runner
    run = fixture.ids["queued"]
    poll = {"device": device, "agents": [name], "authorize": True, "sealed": True, "levels": True}
    try:
        replica.agent(key, name, "runner_poll", **poll)
    except ApiError as error:
        require("HTTP 401" in str(error) or "HTTP 403" in str(error), "replica runner authentication failed unexpectedly")
    else:
        require(False, "the source's private runner key became usable on the paired profile")
    queued = source.agent(key, name, "runner_poll", **poll)["runs"]
    require(any(row["id"] == run for row in queued), "the pre-enrollment run vanished from its authority's runner poll")

    def claim(nonce):
        try:
            result = source.agent(key, name, "run_claim", id=run, nonce=nonce, device=device, hold=True,
                                  levels=True, authorityEpoch=1, generation=0)
        except ApiError as error:
            require("HTTP 409 conflict" in str(error), "the competing claim received an unexpected refusal")
            return None
        if result.get("won"):
            require("fence" in result and "token" not in result, "a reservation returned an execution token")
            return nonce, result["fence"]
        return None

    with ThreadPoolExecutor(max_workers=2) as workers:
        reservations = list(workers.map(claim, (secrets.token_hex(16), secrets.token_hex(16))))
    winners = [result for result in reservations if result is not None]
    require(len(winners) == 1, "more or fewer than one reservation won on the authority")
    (nonce, fence), = winners
    request = secrets.token_hex(16)

    def redeem():
        result = source.agent(key, name, "run_update", id=run, nonce=nonce, fence=fence,
                              requestId=request, operation="redeem")
        require(result.get("mayStart") is True or "token" not in result, "replay returned an execution token")
        return result.get("mayStart")

    with ThreadPoolExecutor(max_workers=2) as workers:
        attempts = [workers.submit(redeem) for _ in range(2)]
        permits = [attempt.result() for attempt in attempts]
    require(permits.count(True) == permits.count(False) == 1 and redeem() is False,
            "enrollment allowed a queued run to start more or fewer than once")
    return {"winning_reservations": 1, "start_permits": 1, "withheld_permits": 2}


def shared_writes(writer, reader, workspace, project, label, timeout, wait):
    def mutate(path, **args):
        return writer.rpc("mutation", path, **args)

    def contains(path, expected, **args):
        return expected in canonical(reader.rpc("query", path, **args))

    project_name = f"Shared project from {label}"
    mutate("projects:update", projectId=project, name=project_name)
    place = {"workspaceId": workspace, "projectId": project}
    title = f"Shared issue from {label}"
    issue = ident(mutate("issues:create", projectId=project, title=title, status="todo"))
    comment = f"Shared comment from {label}"
    mutate("issues:comment", issueId=issue, body=comment)

    doc = ident(mutate("docs:create", **place, title=f"Shared page from {label}"))
    page_text = f"Body written from {label}"

    def write_document():
        try:
            return writer.rpc("action", "docs:write", docId=doc, mode="append", markdown=page_text)
        except ApiError as error:
            if "being initialized" in str(error):
                return None
            raise

    wait("new shared document initialization", timeout, write_document)
    payload = f"Post-enrollment attachment from {label}".encode()
    file_id = upload(writer, doc, f"{label}.txt", payload, "text/plain")
    file = {"sha256": digest(payload), "bytes": len(payload)}

    database = ident(mutate(
        "databases:create", **place, name=f"Shared database from {label}",
        properties=[{"id": "title", "name": "Name", "type": "title"}],
    ))
    row_name = f"Shared database row from {label}"
    row, = mutate("databases:rowsAdd", databaseId=database, rows=[{"title": row_name}])["ids"]
    view = f"Shared view from {label}"
    mutate("databases:saveView", databaseId=database, name=view, type="table", config={})
    form = f"Shared form from {label}"
    mutate("databaseForms:save", databaseId=database, name=form, defaults={}, thankYou="Saved",
           fields=[{"propertyId": "title", "label": "Name", "help": "", "required": True}])

    board_name = f"Shared board from {label}"
    board_data = {"id": "shared-map", "name": board_name, "theme": "paper", "links": [], "arrows": [],
                  "cards": [{"id": "one", "x": 0, "y": 0, "width": {"mode": "fixed", "value": 300},
                             "height": {"mode": "hug"}, "chrome": {"background": True, "fill": "white"},
                             "components": [{"id": "text", "kind": "text", "text": board_name}], "children": []}]}
    board = ident(mutate("boards:create", **place, name=board_name, board=canonical(board_data)))
    board_comment = f"Shared board comment from {label}"
    mutate("boardComments:add", boardId=board, cardId="one", body=board_comment)

    channel = ident(mutate("channels:create", **place, name=f"shared-from-{label}"))
    root = ident(mutate("messages:send", channelId=channel, body=f"Shared message from {label}"))
    reply = f"Shared thread reply from {label}"
    mutate("messages:send", channelId=channel, parentId=root, body=reply)

    rule = f"Shared rule from {label}"
    revision = writer.rpc("query", "workingRules:get", **place)["revision"]
    mutate("workingRules:save", **place, text=rule, expectedRevision=revision)
    checks = {
        "project": lambda: contains("workspaces:get", project_name, workspaceId=workspace),
        "issue": lambda: contains("issues:get", title, issueId=issue),
        "issue comment": lambda: contains("issues:activity", comment, issueId=issue, paginationOpts=PAGE),
        "document": lambda: contains("docs:get", page_text, docId=doc),
        "attachment": lambda: file_read(reader, file_id) == file,
        "database row": lambda: contains("databases:row", row_name, databaseId=database, rowId=row),
        "database view": lambda: contains("databases:get", view, databaseId=database),
        "form definition": lambda: contains("databaseForms:list", form, databaseId=database),
        "board": lambda: contains("boards:load", board_name, boardId=board),
        "board comment": lambda: contains("boardComments:list", board_comment, boardId=board),
        "chat thread": lambda: contains("messages:thread", reply, rootId=root),
        "working rules": lambda: contains("workingRules:get", rule, **place),
    }
    for category, observes in checks.items():
        wait(f"{label} {category} readback", timeout, observes)
    return list(checks)
