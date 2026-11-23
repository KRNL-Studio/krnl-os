"""Compare the portable content of a paired release profile with its raw exports."""

from upgrade_matrix_core import canonical


DEVICE_TABLES = {
    "apiKeys": "local bearer custody",
    "grants": "projection of this device's signed policies",
    "docRevisions": "device-local editor checkpoints",
    "retiredKeys": "local key retirement records",
}
DEVICE_FIELDS = {
    "members": {"agent"},
    "databases": {"timeRefreshAt", "storedComputed", "computedLeases", "computedRelations", "conversion", "rowCount"},
    "databaseRows": {"computedErrors", "searchText", "pendingConversion", "ancestors", "hierarchyOrder"},
    "runs": {"cwd", "deviceKeyId", "requesterKeyId", "resume", "tokenHash", "releaseHash", "claimNonceHash", "heldOn"},
    # Links and relation edges are derived from synced document updates and cells.
    "docLinks": {"_id", "_creationTime"},
    "databaseRelationEdges": {"_id", "_creationTime"},
}
DEVICE_READS = {
    "device keys": "device-local bearer keys",
    "saved issue views": "personal filters",
    "inbox": "personal notifications",
    "inbox count": "personal notifications",
    "document history": "device-local editor checkpoints",
    "work queue and runs": "local runner custody and availability plus portable run rows",
}


def portable_row(table, row):
    return {key: value for key, value in row.items() if key not in DEVICE_FIELDS.get(table, ())}


def portable_export(tables):
    return {
        table: sorted((portable_row(table, row) for row in rows
                       if table != "databaseViews" or row.get("visibility") != "personal"), key=canonical)
        for table, rows in tables.items()
        if table not in DEVICE_TABLES
    }


def pair_projection(path, value):
    if not value:
        return value
    if path == "docs:get":
        checkpoint = {"revision", "revisionMaintenanceAt", "metadataVersion", "contentVersion"}
        return {**value, "doc": {key: item for key, item in value["doc"].items() if key not in checkpoint}}
    if path == "users:me":
        return {key: value[key] for key in ("_id", "_creationTime", "name", "avatarUrl") if key in value}
    if path == "members:list":
        return sorted(({"member": portable_row("members", item["member"]),
                        **({"avatarUrl": item["avatarUrl"]} if "avatarUrl" in item else {})}
                       for item in value), key=canonical)
    if path == "databases:get":
        return {**value, "database": portable_row("databases", value["database"]),
                "views": [row for row in value["views"] if row.get("visibility") != "personal"]}
    if path == "databases:list":
        return sorted((portable_row("databases", row) for row in value), key=canonical)
    return value
