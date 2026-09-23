-- Atlas — sharing schema.
--
-- This lives in an existing shared Supabase project alongside other, unrelated
-- apps. Everything Atlas owns is inside schema `atlas` and the single storage
-- bucket `atlas-share`; nothing here touches anything else.
--
-- Security model, in one paragraph: no client ever talks to Postgres. RLS is on
-- for every table and there are NO policies, so even if the schema were exposed
-- through PostgREST (it is not) every row would be invisible. All access goes
-- through the `atlas-share` edge function, which connects with SUPABASE_DB_URL
-- (service role) and is the only door. Authorisation is the unguessable share
-- token for readers and the SHA-256 of an owner key for the owner.
--
-- Safe to run more than once.

create schema if not exists atlas;

-- ---------------------------------------------------------------- owners

create table if not exists atlas.owners (
  id         bigint generated always as identity primary key,
  name       text        not null,
  key_hash   text        not null unique,   -- lowercase hex SHA-256 of the owner key
  created_at timestamptz not null default now()
);

comment on table atlas.owners is
  'One row per person who can publish. key_hash is sha256(ownerKey) as lowercase hex.';

-- ---------------------------------------------------------------- shares

create table if not exists atlas.shares (
  token      text        primary key,       -- 32 chars base64url, 192 bits of entropy
  owner_id   bigint      not null references atlas.owners(id) on delete cascade,
  kind       text        not null check (kind in ('board', 'note', 'project')),
  ref        text        not null,          -- the owner's local identity for the item (path or id)
  title      text        not null,
  payload    jsonb       not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on column atlas.shares.ref is
  'Opaque to the server: the app''s own handle for the published item (a package path or a project id).';

-- Republish looks a share up by (owner, ref) so the same item keeps its token.
create unique index if not exists shares_owner_ref_idx on atlas.shares (owner_id, ref);
create index if not exists shares_owner_updated_idx on atlas.shares (owner_id, updated_at desc);

-- ---------------------------------------------------------------- comments

create table if not exists atlas.comments (
  id         uuid        primary key default gen_random_uuid(),
  token      text        not null references atlas.shares(token) on delete cascade,
  author     text        not null,
  body       text        not null,
  anchor     text,                          -- card id, task id, or null for the whole item
  parent_id  uuid        references atlas.comments(id) on delete cascade,
  is_owner   boolean     not null default false,
  resolved   boolean     not null default false,
  deleted    boolean     not null default false,
  created_at timestamptz not null default now()
);

comment on column atlas.comments.deleted is
  'Soft delete. `get` never returns deleted rows. Nothing in the API sets it yet; moderation is a manual UPDATE.';

-- The viewer reads a whole thread list per token, oldest first.
create index if not exists comments_token_created_idx on atlas.comments (token, created_at);
-- The owner inbox sweeps every share newer than a timestamp.
create index if not exists comments_created_idx on atlas.comments (created_at desc);
-- Rate limiting counts recent rows for one token.
create index if not exists comments_token_recent_idx on atlas.comments (token, created_at desc);

-- ---------------------------------------------------------------- the workspace log
--
-- §6: the workspace (projects, tasks, messages, agent pings) has its home here
-- and ~/Atlas/.workspace/log.jsonl is a cache of it. Same events as the local
-- file, same reducer (work-core.js), with two additions: `eid`, which makes a
-- push idempotent however many times a flaky phone retries it, and `seq`, which
-- is the one true order. State is the replay of an owner's events in seq order.
--
-- `body` holds the whole original event object. eid/t/by/ev are lifted out of it
-- into columns so they can be indexed and rate-limited on; they are not a second
-- source of truth.

create table if not exists atlas.events (
  seq        bigint generated always as identity primary key,
  owner_id   bigint      not null references atlas.owners(id) on delete cascade,
  eid        text        not null,
  t          bigint      not null,
  "by"       text        not null default 'me',   -- always quoted: BY is a keyword
  ev         text        not null,
  body       jsonb       not null,
  created_at timestamptz not null default now()
);

-- The idempotency key. `insert … on conflict (owner_id, eid) do nothing`.
create unique index if not exists events_owner_eid_idx on atlas.events (owner_id, eid);
-- Every pull is "give me everything after seq N".
create index if not exists events_owner_seq_idx on atlas.events (owner_id, seq);
-- Rate limiting counts a collaborator's recent writes.
create index if not exists events_owner_ev_recent_idx on atlas.events (owner_id, ev, created_at desc);

-- ---------------------------------------------------------------- lock it down

alter table atlas.owners   enable row level security;
alter table atlas.shares   enable row level security;
alter table atlas.comments enable row level security;
alter table atlas.events   enable row level security;

-- If an earlier revision of this file ran, its table is no longer part of the
-- design: §6 replaced per-share task updates with workspace events.
drop table if exists atlas.task_updates;

-- Belt and braces: RLS with no policies already denies everything to anon and
-- authenticated, but revoking removes the tables from those roles entirely.
revoke all on all tables    in schema atlas from anon, authenticated;
revoke all on all sequences in schema atlas from anon, authenticated;
revoke all on all functions in schema atlas from anon, authenticated;
revoke usage on schema atlas from anon, authenticated;

-- And do not hand the grants back out to tables added later.
alter default privileges in schema atlas revoke all on tables    from anon, authenticated;
alter default privileges in schema atlas revoke all on sequences from anon, authenticated;

-- ---------------------------------------------------------------- storage

-- Public bucket: readers have no credentials, so media must be fetchable by URL.
-- The token in the path is the only thing guarding it, exactly as for the share
-- itself. No storage policies are created — uploads and deletes happen with the
-- service role from inside the edge function.
insert into storage.buckets (id, name, public)
values ('atlas-share', 'atlas-share', true)
on conflict (id) do nothing;

-- ---------------------------------------------------------------- the owner
--
-- Run once, with a key you generated yourself and put in ~/Atlas/.atlas/share.json:
--
--   printf '%s' "$ATLAS_OWNER_KEY" | shasum -a 256
--
--   insert into atlas.owners (name, key_hash) values ('Rohit', '<that hex>')
--   on conflict (key_hash) do nothing;
