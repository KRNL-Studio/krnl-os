-- A trial with no card sleeps while nobody uses it. 'moving' is written before Fly is asked to suspend or start
-- the machine, and the worker wakes whatever is left there, so a lost step always ends awake.
ALTER TABLE resources ADD COLUMN sleep_step TEXT CHECK (sleep_step IN ('moving', 'asleep'));
-- When the core has scheduled work due. The worker wakes the machine for it.
ALTER TABLE resources ADD COLUMN wake_at INTEGER;
-- The last time it woke. Nothing could change before then, so its last backup still held everything.
ALTER TABLE resources ADD COLUMN woken_at INTEGER;
