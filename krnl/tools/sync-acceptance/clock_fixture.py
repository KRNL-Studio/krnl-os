"""Run a shared formula's real device-local refresh jobs at two different times."""

from datetime import datetime, timezone

from hosted import fixture
from support import provision_seam, require


def local_formula_clocks(run):
    with run.seam() as harness:
        a, b = harness.a, harness.b
        workspace, project = provision_seam(harness)
        database = a.rpc("mutation", "databases:create", {
            "workspaceId": workspace, "projectId": project, "name": "H4 local formula clocks",
            "properties": [
                {"id": "title", "name": "Name", "type": "title"},
                {"id": "clock", "name": "Clock", "type": "formula",
                 "settings": {"formula": {"expression": "now()", "resultType": "date"}}},
            ],
        })
        (row,) = a.rpc("mutation", "databases:rowsAdd", {"databaseId": database, "rows": [{"title": "Clock fixture"}]})["ids"]
        a.rpc("mutation", "databases:saveView", {
            "databaseId": database, "name": "Clock sort", "type": "table", "visibility": "shared",
            "config": {"sorts": [{"propertyId": "clock", "direction": "asc"}]},
        })
        harness.flush()
        harness.wait_for_quiescence()

        def clock(core, now=None):
            return fixture(core, "formulaClock", database=database, row=row, now=now)

        before_a, before_b = clock(a), clock(b)
        for initial in (before_a, before_b):
            require(initial["due"] and initial["generation"] > 0, "missing positive-control local schedule")
        times = int(before_a["due"]) + 7_200_000, int(before_b["due"]) + 60_000
        require(times[0] > times[1], "fixture did not put A's clock ahead of B's")
        after_a = clock(a, times[0])
        require(clock(b) == before_b, "running A's clock job changed B's local state")
        harness.restart(b)
        require(clock(b) == before_b, "B's local due marker or outbox changed at restart")
        after_b = clock(b, times[1])
        for core, initial, updated, now in ((a, before_a, after_a, times[0]), (b, before_b, after_b, times[1])):
            expected = datetime.fromtimestamp(now / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            require(expected in str(updated["clock"]), f"{core.name} stored formula did not use its injected clock")
            require(updated["generation"] == initial["generation"] + 1 and updated["due"] > now
                    and updated["outbox"] == initial["outbox"],
                    f"{core.name} failed to fence its generation or queued a shared clock write")
            require(clock(core, now) == updated, f"{core.name} executed the same due generation twice")
        harness.heal()
        harness.flush()
        require(clock(a) == after_a and clock(b) == after_b, "sync copied a local formula result or refresh schedule")
        return "two separate clock schedules persisted; both refreshes used local time and produced zero outbound rows"
