-- The admission owns the deadline. A pending core write survives a lost reply.
ALTER TABLE cloud_people ADD COLUMN deletion_at INTEGER;
ALTER TABLE cloud_people ADD COLUMN pending_core INTEGER;
CREATE INDEX cloud_people_due ON cloud_people(deletion_at) WHERE deletion_at IS NOT NULL;

-- Only the workspace browser or desktop grant that asked can use the proof.
CREATE TABLE cloud_account_checks (
    id TEXT PRIMARY KEY,
    admission TEXT NOT NULL REFERENCES cloud_people(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    session BLOB NOT NULL CHECK(length(session)=32),
    expires_at INTEGER NOT NULL,
    authenticated_at INTEGER,
    UNIQUE(admission,session)
) STRICT;
ALTER TABLE auth_flows ADD COLUMN account_check TEXT;
