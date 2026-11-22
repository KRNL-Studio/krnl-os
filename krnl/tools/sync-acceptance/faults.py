"""Versioned fault schedules for signed sync. Missing hooks block their checks."""

from support import active_user, connect, control, require, status


def partition(harness):
    # Pausing both endpoints drains the live rounds and closes both sockets.
    # The pause is durable even if a core restarts in the partition.
    for core in (harness.a, harness.b):
        control(core, "pause", paused=True)
        paused = status(core)
        require(paused["paused"] and paused["address"] is None, f"{core.name} still serves sync while paused")


def heal(harness):
    a, b = harness.a, harness.b
    for core in (a, b):
        control(core, "pause", paused=False)
    connect(a, b, harness.timeout)
    connect(b, a, harness.timeout)
    for core in (a, b):
        active_user(core, harness.timeout)


# Point names identify the frame/commit order the hosted fault adapter must expose.
OFFLINE_DELIVERY = (
    ("reorder_pages", "retain the second data page before the first, then release the first"),
    ("duplicate_delivery", "replay an admitted page byte-for-byte before the next request"),
    ("lost_acknowledgement", "drop the first post-commit acknowledgement and replay from its prior cursor"),
)
CATCH_UP_RESTARTS = (
    ("control", "restart after retaining the first verified control page"),
    ("key", "restart after retaining the first verified key page"),
    ("data", "restart after admitting the first data page"),
    ("blob", "restart after staging the first verified blob page"),
)
REMOVAL_ORDERS = ("data-before-cut", "cut-before-data")


def restart_after_checkpoint(harness, core, phase):
    require(phase in dict(CATCH_UP_RESTARTS), f"unknown catch-up phase: {phase}")
    harness.restart(core)
