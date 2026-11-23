"""Soak transactions through the ordinary API and replay-safe marker reads."""

from collections import defaultdict
import time

import g5

from profile_state import caught_up

MISSING = {"not_found"}


def optional(core, path, **args):
    try:
        return core.rpc("query", path, **args)
    except g5.CheckError as error:
        if str(error).rsplit(": ", 1)[-1] in MISSING:
            return None
        raise


def poll(label, seconds, fn):
    deadline = time.monotonic() + seconds
    while True:
        try:
            result = fn()
        except g5.CheckError as error:
            if not any(code in str(error) for code in ("503", "sync_profile_unavailable", "not_found")):
                raise
            result = None
        if result:
            return result
        if time.monotonic() >= deadline:
            raise g5.CheckError(f"{label} missed {seconds:g}s deadline")
        time.sleep(min(1, max(0, deadline - time.monotonic())))


class Work:
    def __init__(self, run):
        self.run = run
        self.a, self.b = list(run.hosts.values())
        self.timeout = run.config["timeout"]
        self.state = run.work
        self.ops = self.state.setdefault("operations", {})

    def once(self, key, observe, mutate, *, observe_after=False):
        record = self.ops.get(key)
        if record and "value" in record:
            return record["value"]
        if record:
            if not observe:
                raise g5.CheckError(f"{key} has an indeterminate result without an exact lookup")
            value = observe()
            if value is not None:
                self.ops[key] = {"value": value}
                self.run.save_work()
                return value
        self.ops[key] = {"pending": True}
        self.run.save_work()
        # A failed request can have committed. The marker is read before retry.
        outcome = mutate()
        value = observe() if observe_after else outcome
        if observe_after:
            g5.require(value is not None, f"{key} was acknowledged without a local projection")
        self.ops[key] = {"value": value}
        self.run.save_work()
        return value

    def table(self, core, table):
        cursor = None
        while True:
            response = core.rpc("query", "exports:page", workspaceId=self.workspace, table=table, cursor=cursor)
            yield from response["rows"]
            following = response["cursor"]
            if not following:
                return
            g5.require(following != cursor, f"{table} export cursor did not advance")
            cursor = following

    @staticmethod
    def one(rows, matches, detail):
        ids = [row["_id"] for row in rows if matches(row)]
        g5.require(len(ids) <= 1, f"duplicate {detail}")
        return ids[0] if ids else None

    def setup(self):
        a, b = self.a, self.b
        self.run.start_hosts(False)
        if self.state.get("setup"):
            self.workspace, self.project = self.state["setup"]
        else:
            if not a.status().get("userId"):
                a.rpc("mutation", "users:ensure", name="Soak fixture owner")
            name = "Soak fixture workspace"
            self.workspace = self.once("workspace", lambda: self.one(a.rpc("query", "workspaces:mine"),
                                       lambda row: row["name"] == name, "workspace"),
                                       lambda: a.rpc("mutation", "workspaces:create", name=name))
            name = "Soak fixture project"
            self.project = self.once("project", lambda: self.one(self.table(a, "projects"),
                                     lambda row: row["name"] == name, "project"),
                                     lambda: a.rpc("mutation", "projects:create",
                                                   workspaceId=self.workspace, name=name))
            for core in (a, b):
                if not core.status()["optedIn"]:
                    g5.opted_in(core)
            if not a.status().get("personId"):
                a.control("create", workspaceId=self.workspace, deviceName=a.side)
            poll("source signed endpoint", self.timeout, lambda: a.status()["address"])
            if not b.status().get("personId"):
                g5.joined(a, b, "pair")
            self.state["setup"] = [self.workspace, self.project]
            self.run.save_work()
        self.connect()
        poll("authenticated same-person pair and signed project seed", self.timeout, self.pair_ready)

    def pair_ready(self):
        if not all(g5.active(core) for core in (self.a, self.b)):
            return False
        a, b = (core.status() for core in (self.a, self.b))
        g5.require(a["userId"] == b["userId"] and a["personId"] == b["personId"],
                   "native pair activated different signed identities")
        return bool(self.b.rpc("query", "issues:list", projectId=self.project))

    def connect(self):
        if self.run.config["leg"] != "local":
            return
        for receiver, sender in ((self.a, self.b), (self.b, self.a)):
            address = poll(f"{sender.side} loopback endpoint", self.timeout, lambda: sender.status()["address"])
            receiver.control("peer", address=address)

    def pause(self, paused):
        if self.a.status().get("paused") != paused:
            self.a.control("pause", paused=paused)
        if paused:
            g5.require(self.a.status()["address"] is None, "partitioned core still advertises a sync endpoint")

    def find_issue(self, core, marker):
        return self.one(self.table(core, "issues"), lambda row: row["title"] == marker, "issue marker")

    def find_doc(self, core, marker):
        return self.one(self.table(core, "docs"), lambda row: row["title"] == marker, "page marker")

    def find_database(self, core, marker):
        return self.one(self.table(core, "databases"), lambda row: row["name"] == marker, "database marker")

    def find_row(self, core, database, marker):
        return self.one(self.table(core, "databaseRows"),
                        lambda row: row["databaseId"] == database and row["values"]["title"] == marker,
                        "database row marker")

    def comment(self, core, issue, marker):
        activity = core.rpc("query", "issues:activity", issueId=issue, paginationOpts=g5.PAGE)
        entries = [row["entry"] for row in activity["page"] if row["entry"].get("body") == marker]
        g5.require(len(entries) <= 1, "duplicate comment marker")
        return entries[0]["_id"] if entries else None

    def write(self, core, cycle):
        marker = f"Soak {cycle:04d} {core.side}"
        issue = self.once(f"{marker} issue", lambda: self.find_issue(core, marker),
                          lambda: g5.make_issue(core, self.project, marker))
        comment = self.once(f"{marker} comment", lambda: self.comment(core, issue, marker),
                            lambda: core.rpc("mutation", "issues:comment", issueId=issue, body=marker),
                            observe_after=True)
        draft = f"{marker} draft"
        doc = self.once(f"{marker} page", lambda: self.find_doc(core, draft) or self.find_doc(core, marker),
                        lambda: core.rpc("mutation", "docs:create", workspaceId=self.workspace,
                                         projectId=self.project, title=draft))
        self.once(f"{marker} page edit", lambda: self.find_doc(core, marker),
                  lambda: core.rpc("mutation", "docs:update", docId=doc, title=marker))

        name = f"Soak database {core.side}"
        database = self.once(f"{name} id", lambda: self.find_database(core, name),
                             lambda: core.rpc("mutation", "databases:create", workspaceId=self.workspace,
                                              projectId=self.project, name=name,
                                              properties=[{"id": "title", "name": "Name", "type": "title"}]))
        row = self.once(f"{marker} row", lambda: self.find_row(core, database, marker),
                        lambda: core.rpc("mutation", "databases:rowsAdd", databaseId=database,
                                         rows=[{"title": marker}])["ids"][0])
        attachment = None
        if cycle % 10 == 0:
            attachment = self.once(f"{marker} attachment", None, lambda: core.request(
                "upload", doc=doc, size=32768, marker=marker, timeout=self.timeout))
        return {"issue": issue, "comment": comment, "doc": doc, "database": database, "row": row,
                "attachment": attachment, "marker": marker}

    @staticmethod
    def download(core, attachment):
        return core.request("download", storage=attachment["file"])

    def absent(self, core, entry):
        issue = optional(core, "issues:get", issueId=entry["issue"])
        page = optional(core, "docs:get", docId=entry["doc"])
        row = optional(core, "databases:row", databaseId=entry["database"], rowId=entry["row"])
        activity = optional(core, "issues:activity", issueId=entry["issue"], paginationOpts=g5.PAGE)
        comment = any(item["entry"].get("body") == entry["marker"] for item in (activity or {}).get("page", []))
        file = entry["attachment"]
        visible = self.download(core, file) if file else {}
        g5.require(not any((issue, page, row, comment, visible.get("ready"), visible.get("visible"))),
                   f"partition leak of {entry['marker']} at {core.side}")

    def projected(self, core, record):
        issue, doc, row = core.batch([
            {"kind": "query", "path": "issues:get", "args": {"issueId": record["issue"]}},
            {"kind": "query", "path": "docs:get", "args": {"docId": record["doc"]}},
            {"kind": "query", "path": "databases:row",
             "args": {"databaseId": record["database"], "rowId": record["row"]}},
        ])
        marker = record["marker"]
        return bool(issue and issue["issue"]["title"] == marker and doc and doc["doc"]["title"] == marker
                    and row and row["values"]["title"] == marker
                    and self.comment(core, record["issue"], marker) == record["comment"])

    def duplicates(self, entries):
        for core in (self.a, self.b):
            for table, id_key, row_key, entry_key in (
                ("issues", "issue", lambda row: row["title"], lambda entry: entry["marker"]),
                ("docs", "doc", lambda row: row["title"].removesuffix(" draft"), lambda entry: entry["marker"]),
                ("databaseRows", "row", lambda row: (row["databaseId"], row["values"]["title"]),
                 lambda entry: (entry["database"], entry["marker"])),
                ("issueActivity", "comment", lambda row: (row.get("issueId"), row.get("body")),
                 lambda entry: (entry["issue"], entry["marker"])),
            ):
                by_marker = defaultdict(list)
                for row in self.table(core, table):
                    by_marker[row_key(row)].append(row["_id"])
                for entry in entries:
                    got = by_marker[entry_key(entry)]
                    g5.require(len(got) <= 1, f"duplicate {table} marker on {core.side}")
                    g5.require(got == [entry[id_key]], f"{table} marker missing or diverged on {core.side}")

    def converge(self, entries):
        def barrier():
            for core in (self.a, self.b):
                core.tick()
            health = [core.request("metrics") for core in (self.a, self.b)]
            for core, sample in zip((self.a, self.b), health):
                self.run.observe(core.side, sample)
            if any(sample.get("inbox_depth") != 0 for sample in health) or not caught_up(health):
                return None
            if any(head[-1] for head in health[0]["heads"]):
                raise g5.CheckError("accepted stream fork at convergence")
            return health if all(self.projected(core, entry) for core in (self.a, self.b) for entry in entries) else None

        return poll("matched accepted heads, drained queues and ordinary API reads", self.timeout, barrier)

    def attachments(self, entries):
        pending = []
        for source, receiver, entry in zip((self.a, self.b), (self.b, self.a), entries):
            file = entry["attachment"]
            if file:
                expected = {"ready": True, "size": file["size"], "sha256": file["sha256"]}
                g5.require(self.download(source, file) == expected, "source attachment bytes differ")
                pending.append((receiver, file, expected))
        if not pending:
            return 0
        count = len(pending)

        def read():
            missing = []
            for receiver, file, expected in pending:
                actual = self.download(receiver, file)
                if actual.get("ready"):
                    g5.require(actual == expected, f"{receiver.side} attachment bytes diverged")
                else:
                    missing.append((receiver, file, expected))
            pending[:] = missing
            return not pending

        try:
            poll("attachment downloads", self.timeout, read)
        except g5.CheckError as error:
            sides = ", ".join(receiver.side for receiver, _, _ in pending)
            raise g5.CheckError(f"{error}; attachment receivers still pending: {sides}") from error
        return count

    def final_attachments(self, cycles):
        for cycle in cycles:
            if cycle["outcome"] != "pass" or not cycle["attachments"]:
                continue
            for entry in cycle["entries"]:
                file = entry["attachment"]
                expected = {"ready": True, "size": file["size"], "sha256": file["sha256"]}
                for core in (self.a, self.b):
                    g5.require(self.download(core, file) == expected,
                               f"{entry['marker']} attachment missing or diverged on {core.side} after restart")
