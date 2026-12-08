CREATE TABLE workspace_invites (
    id TEXT PRIMARY KEY NOT NULL,
    digest BLOB NOT NULL UNIQUE CHECK (length(digest) = 32),
    email TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    used_at INTEGER
) STRICT;

ALTER TABLE auth_flows ADD COLUMN invite_digest BLOB CHECK (length(invite_digest) = 32);
ALTER TABLE dashboard_sessions ADD COLUMN invite_digest BLOB CHECK (length(invite_digest) = 32);
ALTER TABLE dashboard_sessions ADD COLUMN verified_email TEXT;

CREATE TABLE workspace_attempts (
    owner_id TEXT NOT NULL REFERENCES accounts(id),
    attempted_at INTEGER NOT NULL
) STRICT;
CREATE INDEX workspace_attempts_expiry ON workspace_attempts(attempted_at);
CREATE INDEX workspace_history ON workspaces(owner_id, created_at DESC, id DESC);
