ALTER TABLE resources ADD COLUMN lifecycle_step TEXT CHECK (
    lifecycle_step IN ('fence', 'backup', 'stop', 'suspended', 'start', 'open')
);
ALTER TABLE resources ADD COLUMN lifecycle_review TEXT;

CREATE TABLE lifecycle_jobs_upgrade (
    id INTEGER PRIMARY KEY,
    environment TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN (
        'webhook', 'checkout', 'subscription', 'provision', 'suspend', 'resume', 'purge', 'delete'
    )),
    reference TEXT NOT NULL,
    workspace_id TEXT REFERENCES workspaces(id),
    generation INTEGER,
    run_after INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER,
    UNIQUE (environment, action, reference)
) STRICT;

INSERT INTO lifecycle_jobs_upgrade SELECT * FROM jobs;
DROP TABLE jobs;
ALTER TABLE lifecycle_jobs_upgrade RENAME TO jobs;
CREATE INDEX billing_jobs_due ON jobs(environment, run_after);
CREATE INDEX jobs_by_workspace ON jobs(workspace_id, action, lease_until);

-- Earlier billing workers closed the route without stopping the machine.
INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
SELECT b.environment, 'suspend', w.id, w.id, w.generation, unixepoch()
FROM workspaces w JOIN resources r ON r.workspace_id = w.id CROSS JOIN billing_installation b
WHERE w.access_state = 'suspended' AND r.provision_step = 'complete'
  AND r.provision_generation = w.generation AND r.provision_review IS NULL;
