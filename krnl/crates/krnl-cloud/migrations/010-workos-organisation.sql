ALTER TABLE workspaces ADD COLUMN workos_org_id TEXT CHECK (
    workos_org_id IS NULL OR (
        plan = 'team' AND length(workos_org_id) > 0 AND trim(workos_org_id) = workos_org_id
    )
);
CREATE UNIQUE INDEX workspaces_workos_org_id ON workspaces(workos_org_id);

CREATE TRIGGER workspaces_keep_workos_org_id
BEFORE UPDATE OF workos_org_id ON workspaces
WHEN OLD.workos_org_id IS NOT NULL AND NEW.workos_org_id IS NOT OLD.workos_org_id
BEGIN
    SELECT RAISE(ABORT, 'workspace WorkOS organisation is immutable');
END;

-- The earlier worker stopped these Team jobs before creating any provider resources.
UPDATE resources SET provision_step = 'workos_organisation', provision_review = NULL
WHERE provision_step = 'app'
  AND (provision_review IS NULL OR provision_review = 'workspace has no WorkOS organisation binding')
  AND fly_app_id IS NULL AND fly_machine_id IS NULL AND fly_volume_id IS NULL AND flycast_ip IS NULL
  AND r2_bucket_id IS NULL AND r2_token_id IS NULL AND upstream_addr IS NULL
  AND NOT EXISTS (SELECT 1 FROM resource_create_attempts a WHERE a.workspace_id = resources.workspace_id)
  AND EXISTS (
      SELECT 1 FROM workspaces w WHERE w.id = resources.workspace_id AND w.generation = resources.provision_generation
        AND w.plan = 'team' AND w.access_state <> 'deleted' AND w.slug IS NOT NULL
  )
  AND EXISTS (SELECT 1 FROM billing_installation);

INSERT INTO jobs (environment, action, reference, workspace_id, generation, run_after)
SELECT b.environment, 'provision', r.workspace_id, r.workspace_id, r.provision_generation, unixepoch()
FROM resources r CROSS JOIN billing_installation b
WHERE r.provision_step = 'workos_organisation'
ON CONFLICT (environment, action, reference) DO NOTHING;
