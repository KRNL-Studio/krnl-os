// Hosted backup uses engine-owned tables. The app and Supabase Data API have no policies on them.
export function backupStatements(schema: string): string[] {
  const registry = `${schema}.backup_registry`;
  const requests = `${schema}.backup_requests`;
  const controls = `${schema}.backup_controls`;
  const uploads = `${schema}.backup_uploads`;
  return [
    `create table if not exists ${registry} (
      id text primary key,
      workspace text,
      owner_key text,
      state jsonb,
      terminal jsonb,
      check ((state is not null and terminal is null and workspace is not null and owner_key is not null)
          or (state is null and terminal is not null and workspace is null and owner_key is null))
    );`,
    `alter table ${registry} enable row level security;`,
    `create unique index if not exists backup_active_workspace_owner on ${registry}
      (workspace, owner_key) where state is not null;`,
    `create table if not exists ${requests} (
      backup_id text not null references ${registry}(id),
      request_id text not null,
      fingerprint text not null,
      result jsonb not null,
      primary key (backup_id, request_id)
    );`,
    `alter table ${requests} enable row level security;`,
    `create table if not exists ${controls} (
      backup_id text not null references ${registry}(id),
      generation bigint not null,
      successor text not null,
      receipt jsonb not null,
      primary key (backup_id, generation),
      unique (backup_id, successor)
    );`,
    `alter table ${controls} enable row level security;`,
    `create table if not exists ${uploads} (
      backup_id text not null references ${registry}(id),
      id text not null,
      phase text not null check (phase in ('pending', 'complete', 'retired')),
      generation bigint not null,
      manifest jsonb,
      base jsonb,
      receipt jsonb,
      expires_at bigint not null,
      sweep_at bigint,
      bytes bigint not null,
      part_count integer not null,
      received integer[] not null default '{}',
      delete_index integer not null default 0,
      primary key (backup_id, id)
    );`,
    `alter table ${uploads} enable row level security;`,
    `create index if not exists backup_uploads_by_sweep on ${uploads} (sweep_at) where sweep_at is not null;`,
  ];
}
