-- One AI in all of a person's spaces (docs/spaces.md). What it may do in each is kept by that space's core.
-- Nothing an AI sends or is told is kept here.

-- An OAuth client. One that nobody has approved is removed after a day.
CREATE TABLE ai_clients (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    redirects TEXT NOT NULL CHECK (json_valid(redirects)),
    created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX ai_clients_age ON ai_clients(created_at);

CREATE TABLE ai_connections (
    id TEXT PRIMARY KEY NOT NULL,
    account TEXT NOT NULL REFERENCES accounts(id),
    client TEXT NOT NULL REFERENCES ai_clients(id),
    write INTEGER NOT NULL CHECK (write IN (0, 1)),
    -- The address its tokens are for: this control plane's, or that of the workspace it was made at.
    resource TEXT NOT NULL,
    -- What its person had made stricter where it was made. Each new space starts with it.
    settings TEXT CHECK (json_valid(settings)),
    -- Made at one workspace and moved here: that workspace, and its row in the core.
    moved_from TEXT REFERENCES workspaces(id),
    moved_grant TEXT,
    -- NULL until that core has let go of it.
    ready_at INTEGER,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    ended_at INTEGER,
    CHECK ((moved_from IS NULL) = (moved_grant IS NULL)),
    CHECK (ready_at IS NOT NULL OR moved_from IS NOT NULL)
) STRICT;
CREATE INDEX ai_connections_account ON ai_connections(account, created_at);
CREATE UNIQUE INDEX ai_connections_moved ON ai_connections(moved_from, moved_grant) WHERE moved_from IS NOT NULL;
CREATE INDEX ai_connections_client ON ai_connections(client);

-- Codes and tokens, by the SHA-256 of each. A used one is kept until it runs out, so that a second use is seen.
CREATE TABLE ai_tokens (
    digest BLOB PRIMARY KEY NOT NULL CHECK (length(digest) = 32),
    connection TEXT NOT NULL REFERENCES ai_connections(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    challenge TEXT,
    redirect TEXT,
    CHECK ((kind = 'code') = (challenge IS NOT NULL AND redirect IS NOT NULL))
) STRICT;
CREATE INDEX ai_tokens_connection ON ai_tokens(connection);
CREATE INDEX ai_tokens_expiry ON ai_tokens(expires_at);

-- Where a connection has been, or was turned off. turn goes up when its person turns a space on again. told is
-- the last turn whose end the core has heard of.
CREATE TABLE ai_spaces (
    connection TEXT NOT NULL REFERENCES ai_connections(id) ON DELETE CASCADE,
    workspace TEXT NOT NULL REFERENCES workspaces(id),
    turn INTEGER NOT NULL DEFAULT 1,
    off_at INTEGER,
    told INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (connection, workspace)
) STRICT, WITHOUT ROWID;
CREATE INDEX ai_spaces_workspace ON ai_spaces(workspace);

-- What waited for each person when a workspace last went to sleep: two numbers, and no words.
CREATE TABLE space_counts (
    workspace TEXT NOT NULL REFERENCES workspaces(id),
    account TEXT NOT NULL REFERENCES accounts(id),
    unread INTEGER NOT NULL,
    waiting INTEGER NOT NULL,
    counted_at INTEGER NOT NULL,
    PRIMARY KEY (workspace, account)
) STRICT, WITHOUT ROWID;

-- What people call the workspace now. It is renamed in its own core.
ALTER TABLE workspaces ADD COLUMN name_now TEXT;

-- The connection request a sign-in goes back to.
ALTER TABLE auth_flows ADD COLUMN connect TEXT;

-- The Personal space that comes with a Team seat, and the policies its person accepted.
CREATE TABLE seat_spaces (
    workspace TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id),
    started_at INTEGER NOT NULL,
    terms_version INTEGER NOT NULL CHECK (terms_version > 0),
    privacy_version INTEGER NOT NULL CHECK (privacy_version > 0)
) STRICT;

-- It ends as operator grants and trials do.
DROP INDEX unbilled_term_due;
CREATE INDEX unbilled_term_due ON workspaces(billing_access_until)
    WHERE billing_state IN ('comp', 'open_trial', 'seat') AND access_state = 'active';
