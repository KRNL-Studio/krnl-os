-- One-time setup of Atlas in a Supabase project (run as `postgres`). Applied to the
-- KRNL OS project (Mumbai, <supabase-project-ref>; see docs/go-live.md) on 2026-10-05.
--
-- Atlas connects as atlas_app, which owns schema `atlas` and nothing else: it cannot
-- read or write any other schema in the project. Its tables and indexes are created by
-- `npm run db:migrate` (server/engine/sql.ts), as atlas_app.

create role atlas_app login noinherit password 'SET-A-GENERATED-PASSWORD';  -- vault: Atlas → ATLAS_DATABASE_URL
alter role atlas_app set search_path = atlas;
alter role atlas_app set statement_timeout = '30s';
alter role atlas_app connection limit 20;
grant atlas_app to postgres;            -- so postgres may create the schema for it
create schema atlas authorization atlas_app;
revoke all on schema atlas from public;

-- Live updates. Committed changes are announced on private Realtime channels; the payload
-- is just table names. atlas_app may not write realtime.messages, so it calls this one
-- function, which runs as its owner and can do nothing but send a private broadcast.
-- (Until 2026-10-11 the topics were public, named only by an HMAC; the old public
-- `announce` function was dropped once every client had moved to private channels.)
create schema atlas_private;
revoke all on schema atlas_private from public;
create function atlas_private.announce_private(payload jsonb, topic text) returns void
  language sql security definer set search_path = ''
  as $$ select realtime.send(payload, 'changed', topic, true) $$;
revoke all on function atlas_private.announce_private(jsonb, text) from public;
grant usage on schema atlas_private to atlas_app;
grant execute on function atlas_private.announce_private(jsonb, text) to atlas_app;

-- Who may listen. A topic is `atlas-<home>-<hmac>` (server/engine/runtime.ts topicFor): `g`
-- for everyone signed in, `u<user id>` for one user, `w<workspace id>` for a workspace's
-- members, and `p<workspace id>` for its presence room (src/backend/presence.ts), the only
-- topics where browsers send messages themselves. Listeners present a ten-minute pass from Atlas (/api/realtime-token, signed with
-- the project's legacy JWT secret, server/realtime.ts) with `atlas: "1"`, `atlas_user` and
-- `atlas_workspaces`. The pass has the `anon` role, which other apps in this project already
-- hand to anyone with the public key, so it opens nothing outside these channels.
create policy atlas_listen on realtime.messages for select to anon using (
  realtime.messages.extension = 'broadcast'
  and coalesce((select auth.jwt()) ->> 'atlas', '') = '1'
  and case
    when realtime.topic() like 'atlas-g-%' then true
    when realtime.topic() like 'atlas-u%' then substr(split_part(realtime.topic(), '-', 2), 2) = (select auth.jwt()) ->> 'atlas_user'
    when realtime.topic() like 'atlas-w%' or realtime.topic() like 'atlas-p%'
      then coalesce(((select auth.jwt()) -> 'atlas_workspaces') ? substr(split_part(realtime.topic(), '-', 2), 2), false)
    else false
  end
);
create policy atlas_presence on realtime.messages for insert to anon with check (
  realtime.messages.extension = 'broadcast'
  and coalesce((select auth.jwt()) ->> 'atlas', '') = '1'
  and realtime.topic() like 'atlas-p%'
  and coalesce(((select auth.jwt()) -> 'atlas_workspaces') ? substr(split_part(realtime.topic(), '-', 2), 2), false)
);

-- Connect through the transaction pooler (port 6543) with sslmode=require:
--   postgresql://atlas_app.<project ref>:<password>@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require
