-- The route stays closed from reservation until a normal boot has proved its identity.
CREATE TABLE workspace_restore_audit (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    generation INTEGER NOT NULL,
    image_digest TEXT NOT NULL,
    requested_backup TEXT,
    replace_running INTEGER NOT NULL,
    backup_ref TEXT NOT NULL,
    backup_at INTEGER NOT NULL,
    backup_bytes INTEGER NOT NULL,
    old_machine_id TEXT NOT NULL,
    old_volume_id TEXT NOT NULL,
    new_volume_name TEXT NOT NULL UNIQUE,
    new_volume_id TEXT UNIQUE,
    new_machine_id TEXT UNIQUE,
    started_at INTEGER NOT NULL,
    fenced_at INTEGER,
    final_backup_at INTEGER,
    detached_at INTEGER,
    volume_requested_at INTEGER,
    volume_at INTEGER,
    machine_requested_at INTEGER,
    machine_at INTEGER,
    restored_at INTEGER,
    updated_at INTEGER,
    finished_at INTEGER,
    review TEXT
) STRICT;
CREATE UNIQUE INDEX workspace_restore_pending ON workspace_restore_audit(workspace_id) WHERE finished_at IS NULL;
CREATE INDEX workspace_restore_history ON workspace_restore_audit(workspace_id, id);
