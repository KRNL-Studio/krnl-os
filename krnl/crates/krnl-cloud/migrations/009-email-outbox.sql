ALTER TABLE accounts ADD COLUMN verified_email TEXT;

-- Use the most recently created session where one still exists. New WorkOS
-- sign-ins and refreshes keep the account address even after sessions expire.
UPDATE accounts SET verified_email = (
    SELECT s.verified_email FROM dashboard_sessions s
    WHERE s.account_id = accounts.id ORDER BY s.rowid DESC LIMIT 1
);

CREATE TABLE email_outbox (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    kind TEXT NOT NULL,
    event_key TEXT NOT NULL,
    notice TEXT NOT NULL,
    run_after INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sent', 'expired', 'held')),
    attempts INTEGER NOT NULL DEFAULT 0,
    first_attempt_at INTEGER,
    recipient TEXT,
    payload TEXT,
    lease_token TEXT,
    lease_until INTEGER,
    sent_at INTEGER,
    UNIQUE (workspace_id, kind, event_key)
) STRICT;

CREATE INDEX email_outbox_due ON email_outbox(run_after, id) WHERE state = 'pending';
