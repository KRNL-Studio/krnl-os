-- A trial with no card is ours alone. One row per owner and per mailbox, kept for good.
CREATE TABLE open_trials (
    owner_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),
    mailbox TEXT NOT NULL UNIQUE,
    workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id),
    started_at INTEGER NOT NULL,
    terms_version INTEGER NOT NULL CHECK (terms_version > 0),
    privacy_version INTEGER NOT NULL CHECK (privacy_version > 0)
) STRICT;
CREATE INDEX open_trials_started ON open_trials(started_at);

-- Operator grants and trials end the same way.
DROP INDEX comp_due;
CREATE INDEX unbilled_term_due ON workspaces(billing_access_until)
    WHERE billing_state IN ('comp', 'open_trial') AND access_state = 'active';

-- Days of an open trial left when its owner chose a plan. The first charge waits for them.
-- trial_days stays what it was: the card trial, which makes a claim in owner_trials.
ALTER TABLE checkout_attempts ADD COLUMN open_trial_days INTEGER NOT NULL DEFAULT 0
    CHECK (open_trial_days >= 0 AND (open_trial_days = 0 OR trial_days = 0));
