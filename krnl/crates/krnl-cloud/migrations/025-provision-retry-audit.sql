-- Operators have no dashboard account. Keep their retries separate from the owner's audit events.
CREATE TABLE provision_retry_audit (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    occurred_at INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    job_id INTEGER NOT NULL,
    step TEXT NOT NULL,
    reason TEXT NOT NULL
) STRICT;
CREATE INDEX provision_retries_by_workspace ON provision_retry_audit(workspace_id, id);
