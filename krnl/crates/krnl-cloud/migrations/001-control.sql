CREATE TABLE accounts (
    id TEXT PRIMARY KEY NOT NULL,
    workos_subject TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE auth_flows (
    digest BLOB PRIMARY KEY CHECK (length(digest) = 32),
    state TEXT NOT NULL,
    pkce_verifier TEXT NOT NULL,
    expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX auth_flows_expiry ON auth_flows(expires_at);

CREATE TABLE dashboard_sessions (
    digest BLOB PRIMARY KEY CHECK (length(digest) = 32),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    refresh_ciphertext BLOB NOT NULL,
    authenticated_at INTEGER,
    expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX dashboard_sessions_expiry ON dashboard_sessions(expires_at);

CREATE TABLE workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    slug TEXT UNIQUE,
    owner_id TEXT NOT NULL REFERENCES accounts(id),
    display_name TEXT NOT NULL,
    plan TEXT NOT NULL,
    seats INTEGER NOT NULL CHECK ((plan = 'solo' AND seats = 1) OR (plan = 'team' AND seats >= 2)),
    region TEXT NOT NULL,
    billing_state TEXT NOT NULL,
    access_state TEXT NOT NULL,
    observed_state TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation >= 1),
    retention_deadline INTEGER,
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX workspaces_by_owner ON workspaces(owner_id, id);

CREATE TABLE slug_reservations (
    slug TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id),
    expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX slug_reservations_expiry ON slug_reservations(expires_at);

CREATE TABLE audit (
    id INTEGER PRIMARY KEY,
    occurred_at INTEGER NOT NULL,
    actor_id TEXT NOT NULL REFERENCES accounts(id),
    workspace_id TEXT REFERENCES workspaces(id),
    event TEXT NOT NULL,
    outcome TEXT NOT NULL
) STRICT;
