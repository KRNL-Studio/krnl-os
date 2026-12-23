-- A recovery hold survives billing reconciliation and worker restarts.
ALTER TABLE bring_ins ADD COLUMN operator_held INTEGER NOT NULL DEFAULT 0 CHECK (operator_held IN (0, 1));
ALTER TABLE bring_ins ADD COLUMN adopted INTEGER NOT NULL DEFAULT 0 CHECK (adopted IN (0, 1));
