-- The owner stays on workspaces. Only admitted accounts can open a Team home.
CREATE TABLE cloud_people (
    id TEXT PRIMARY KEY,
    workspace TEXT NOT NULL REFERENCES workspaces(id),
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('member','guest','admin')),
    member TEXT,
    account TEXT REFERENCES accounts(id),
    digest BLOB UNIQUE CHECK(length(digest)=32),
    expires INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','applying','active','removing')),
    membership TEXT,
    revision INTEGER NOT NULL,
    confirmed_until INTEGER NOT NULL DEFAULT 0,
    missing_since INTEGER,
    UNIQUE(workspace,email),
    UNIQUE(workspace,account),
    UNIQUE(workspace,member),
    CHECK((state='pending')=(digest IS NOT NULL)),
    CHECK((state='pending')=(account IS NULL))
) STRICT;
CREATE INDEX cloud_people_account ON cloud_people(account,workspace);
CREATE TABLE cloud_browsers (
    digest BLOB PRIMARY KEY CHECK(length(digest)=32),
    workspace TEXT NOT NULL REFERENCES workspaces(id),
    account TEXT NOT NULL REFERENCES accounts(id),
    revision INTEGER NOT NULL,
    expires INTEGER NOT NULL
) STRICT;
CREATE INDEX cloud_browsers_expiry ON cloud_browsers(expires);
ALTER TABLE auth_flows ADD COLUMN joining INTEGER NOT NULL DEFAULT 0;

-- Count attempts even after the invitation is revoked or delivery fails.
CREATE TABLE cloud_invitation_sends (
    workspace TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    address_hash BLOB NOT NULL CHECK(length(address_hash)=32),
    sent_at INTEGER NOT NULL
) STRICT;
CREATE INDEX cloud_invitation_workspace ON cloud_invitation_sends(workspace,sent_at);
CREATE INDEX cloud_invitation_expiry ON cloud_invitation_sends(sent_at);
