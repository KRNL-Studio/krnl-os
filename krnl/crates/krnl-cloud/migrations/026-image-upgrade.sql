-- The unfinished row also reserves this workspace across command and worker restarts.
CREATE TABLE image_upgrade_audit (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    generation INTEGER NOT NULL,
    command TEXT NOT NULL DEFAULT 'ops-upgrade',
    from_digest TEXT NOT NULL,
    to_digest TEXT NOT NULL,
    from_commit TEXT NOT NULL,
    to_commit TEXT NOT NULL,
    allow_downgrade INTEGER NOT NULL CHECK (allow_downgrade IN (0, 1)),
    started_at INTEGER NOT NULL,
    backup_ref TEXT,
    backup_at INTEGER,
    install_at INTEGER,
    rollback_at INTEGER,
    release_at INTEGER,
    outcome TEXT CHECK (outcome IN ('upgraded', 'rolled_back', 'backup_failed', 'review', 'access_changed')),
    finished_at INTEGER,
    CHECK (finished_at IS NULL OR outcome IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX image_upgrade_pending ON image_upgrade_audit(workspace_id) WHERE finished_at IS NULL;
CREATE INDEX image_upgrade_history ON image_upgrade_audit(workspace_id, id);
