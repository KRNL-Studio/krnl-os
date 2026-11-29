CREATE TABLE workspace_exports (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    owner_id TEXT NOT NULL REFERENCES accounts(id),
    state TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'failed', 'expired')),
    object_key TEXT,
    sha256 TEXT,
    bytes INTEGER,
    encrypted_unlock_key BLOB,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    completed_at INTEGER,
    error TEXT
) STRICT;
CREATE INDEX workspace_exports_by_workspace ON workspace_exports(workspace_id);

CREATE TABLE deletion_journal (
    workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id),
    slug TEXT NOT NULL UNIQUE,
    reason TEXT NOT NULL CHECK (reason IN ('owner_requested', 'retention_expired')),
    requested_by TEXT REFERENCES accounts(id),
    requested_at INTEGER NOT NULL,
    billing_cancelled_at INTEGER,
    routing_frozen_at INTEGER,
    machine_deleted_at INTEGER,
    volume_deleted_at INTEGER,
    app_deleted_at INTEGER,
    r2_objects_deleted_at INTEGER,
    r2_bucket_deleted_at INTEGER,
    r2_token_deleted_at INTEGER,
    escrow_deleted_at INTEGER,
    escrow_tombstoned INTEGER NOT NULL DEFAULT 0 CHECK (escrow_tombstoned IN (0, 1)),
    completed_at INTEGER,
    physical_expiry_at INTEGER,
    tombstone_recorded_at INTEGER
) STRICT;

CREATE TRIGGER deleting_workspace_is_terminal
BEFORE UPDATE OF access_state, slug ON workspaces
WHEN old.access_state IN ('deleting', 'deleted') AND (
    new.slug IS NOT old.slug OR new.access_state NOT IN ('deleting', 'deleted')
    OR (old.access_state = 'deleted' AND new.access_state <> 'deleted')
)
BEGIN
    SELECT RAISE(ABORT, 'workspace deletion is terminal');
END;

CREATE TABLE jobs_upgrade (
    id INTEGER PRIMARY KEY,
    environment TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN (
        'webhook', 'checkout', 'subscription', 'provision', 'suspend', 'resume', 'purge', 'delete', 'export'
    )),
    reference TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id),
    generation INTEGER,
    run_after INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    deletion_started INTEGER NOT NULL DEFAULT 0 CHECK (deletion_started IN (0, 1)),
    UNIQUE (environment, action, reference)
) STRICT;

INSERT INTO jobs_upgrade SELECT * FROM jobs;
DROP TABLE jobs;
ALTER TABLE jobs_upgrade RENAME TO jobs;
CREATE INDEX billing_jobs_due ON jobs(environment, run_after);
CREATE INDEX jobs_by_workspace ON jobs(workspace_id, action, lease_until);
CREATE INDEX workspaces_retention_due ON workspaces(retention_deadline) WHERE access_state = 'suspended';
