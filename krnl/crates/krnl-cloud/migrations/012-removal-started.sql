ALTER TABLE jobs ADD COLUMN deletion_started INTEGER NOT NULL DEFAULT 0 CHECK (deletion_started IN (0, 1));
