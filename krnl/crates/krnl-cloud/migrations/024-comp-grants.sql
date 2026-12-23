-- A grant is its own checkout record. No provider attempt, payment or trial is needed.
CREATE TABLE comp_grants (
    id TEXT PRIMARY KEY NOT NULL,
    email TEXT NOT NULL,
    plan TEXT NOT NULL,
    seats INTEGER NOT NULL CHECK ((plan = 'solo' AND seats = 1) OR (plan = 'team' AND seats >= 2)),
    created_at INTEGER NOT NULL,
    ends_at INTEGER CHECK (ends_at > created_at),
    revoked_at INTEGER,
    workspace_id TEXT UNIQUE REFERENCES workspaces(id),
    accepted_at INTEGER,
    terms_version INTEGER CHECK (terms_version > 0),
    privacy_version INTEGER CHECK (privacy_version > 0),
    CHECK ((workspace_id IS NULL) = (accepted_at IS NULL)
       AND (workspace_id IS NULL) = (terms_version IS NULL)
       AND (workspace_id IS NULL) = (privacy_version IS NULL))
) STRICT;

CREATE INDEX comp_available ON comp_grants(email, plan, seats, created_at)
    WHERE workspace_id IS NULL AND revoked_at IS NULL;
CREATE INDEX comp_due ON workspaces(billing_access_until)
    WHERE billing_state = 'comp' AND access_state = 'active';
