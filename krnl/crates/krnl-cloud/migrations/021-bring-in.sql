-- A hold precedes the first provisioning job. Once published, the source
-- and the exact restore object stay fixed across retries and billing changes.
CREATE TABLE bring_ins (
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
    buyer TEXT NOT NULL,
    pinned_sha256 TEXT,
    source_workspace TEXT,
    review_sha256 TEXT,
    target_slug TEXT,
    opening_addr TEXT,
    source_sha256 TEXT,
    seed TEXT UNIQUE,
    object TEXT,
    rows INTEGER,
    files INTEGER,
    released INTEGER NOT NULL DEFAULT 0 CHECK (released IN (0, 1)),
    CHECK ((source_sha256 IS NULL AND seed IS NULL AND object IS NULL AND released = 0)
        OR (source_sha256 IS NOT NULL AND pinned_sha256 IS source_sha256 AND length(source_sha256) = 64
            AND seed IS NOT NULL AND object IS NOT NULL))
) STRICT;

-- Operators have no dashboard account. Do not attribute their actions to the buyer.
CREATE TABLE bring_in_audit (
    id INTEGER PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES bring_ins(workspace_id),
    occurred_at INTEGER NOT NULL,
    operator TEXT NOT NULL,
    event TEXT NOT NULL,
    generation INTEGER NOT NULL,
    source_sha256 TEXT,
    other_humans INTEGER
) STRICT;
