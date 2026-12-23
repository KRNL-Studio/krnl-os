ALTER TABLE accounts ADD COLUMN verified_email TEXT;

-- A refresh can change the address on an older session. Trust only unanimous
-- verified addresses across all stored sessions for an account.
UPDATE accounts SET verified_email = (
    SELECT min(s.verified_email) FROM dashboard_sessions s
    WHERE s.account_id = accounts.id
    HAVING count(s.verified_email) = count(*) AND count(DISTINCT s.verified_email) = 1
);

CREATE TABLE email_outbox (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL,
    event_key TEXT NOT NULL,
    notice TEXT NOT NULL,
    run_after INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'expired', 'held', 'superseded')),
    attempts INTEGER NOT NULL DEFAULT 0,
    first_attempt_at INTEGER,
    uncertain_since INTEGER,
    recipient TEXT,
    payload TEXT,
    lease_token TEXT,
    lease_until INTEGER,
    sent_at INTEGER,
    UNIQUE (workspace_id, kind, event_key)
) STRICT;

CREATE INDEX email_outbox_due ON email_outbox(run_after, id) WHERE state = 'pending';
