-- A workspace's browser session lasts as long as the KRNL Cloud sign-in it came from (gateway/browser.rs).
-- Rows from before have neither, and end when they did before.
ALTER TABLE cloud_browsers ADD COLUMN session BLOB CHECK(session IS NULL OR length(session)=32);
-- When WorkOS last said that its person may open this workspace.
ALTER TABLE cloud_browsers ADD COLUMN checked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX cloud_browsers_session ON cloud_browsers(session);
-- The workspace page a sign-in was started for.
ALTER TABLE auth_flows ADD COLUMN open TEXT;
