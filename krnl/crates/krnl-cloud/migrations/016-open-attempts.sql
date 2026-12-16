-- Attempts let through without an invite under open sign-up, for their own global limit. Refused
-- attempts stay 0, so accounts that cannot reserve never use it up.
ALTER TABLE workspace_attempts ADD COLUMN without_invite INTEGER NOT NULL DEFAULT 0 CHECK (without_invite IN (0, 1));
CREATE INDEX workspace_attempts_without_invite ON workspace_attempts(without_invite) WHERE without_invite = 1;
