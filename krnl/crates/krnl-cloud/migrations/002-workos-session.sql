-- Earlier sessions have no verified WorkOS session ID or access deadline.
DELETE FROM dashboard_sessions;
ALTER TABLE dashboard_sessions ADD COLUMN workos_sid TEXT NOT NULL DEFAULT '' CHECK (length(workos_sid) BETWEEN 1 AND 256);
ALTER TABLE dashboard_sessions ADD COLUMN access_until INTEGER NOT NULL DEFAULT 0;
