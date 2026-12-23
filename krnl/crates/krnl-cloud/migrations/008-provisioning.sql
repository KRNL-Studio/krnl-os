ALTER TABLE resources ADD COLUMN provision_step TEXT;
ALTER TABLE resources ADD COLUMN provision_generation INTEGER;
ALTER TABLE resources ADD COLUMN provision_review TEXT;
ALTER TABLE resources ADD COLUMN fly_network TEXT;
ALTER TABLE resources ADD COLUMN flycast_ip TEXT;
ALTER TABLE resources ADD COLUMN fly_volume_id TEXT;
ALTER TABLE resources ADD COLUMN r2_bucket_id TEXT;
ALTER TABLE resources ADD COLUMN r2_bucket_name TEXT;
ALTER TABLE resources ADD COLUMN r2_token_id TEXT;
ALTER TABLE resources ADD COLUMN installed_image_digest TEXT;
ALTER TABLE resources ADD COLUMN last_verified_backup TEXT;
ALTER TABLE resources ADD COLUMN last_verified_backup_at INTEGER;

CREATE UNIQUE INDEX resources_flycast_ip ON resources(flycast_ip);
CREATE UNIQUE INDEX resources_fly_volume ON resources(fly_volume_id);
CREATE UNIQUE INDEX resources_r2_bucket ON resources(r2_bucket_id);
CREATE UNIQUE INDEX resources_r2_token ON resources(r2_token_id);

-- A null rejection means the submission is unresolved. Never clear that intent
-- until the result supplies a proved ID, even if the inventory looks empty.
CREATE TABLE resource_create_attempts (
    workspace_id TEXT NOT NULL REFERENCES resources(workspace_id),
    kind TEXT NOT NULL,
    rejection INTEGER,
    PRIMARY KEY (workspace_id, kind)
) STRICT;
