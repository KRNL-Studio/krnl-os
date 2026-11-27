-- Earlier attempts lack invite eligibility. Keep them in the owner window.
ALTER TABLE workspace_attempts ADD COLUMN invited INTEGER NOT NULL DEFAULT 0 CHECK (invited IN (0, 1));
CREATE INDEX workspace_attempts_owner ON workspace_attempts(owner_id);
CREATE INDEX workspace_attempts_invited ON workspace_attempts(invited) WHERE invited = 1;
