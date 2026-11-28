CREATE TABLE resources (
    workspace_id TEXT PRIMARY KEY NOT NULL REFERENCES workspaces(id),
    upstream_addr TEXT UNIQUE,
    fly_app_id TEXT UNIQUE,
    fly_machine_id TEXT UNIQUE
) STRICT;
