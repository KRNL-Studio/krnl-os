-- One-time setup of Atlas in a Supabase project (run as `postgres`). Applied to the
-- KRNL OS project (Mumbai, jrlkifrwgcabqyfnwwvf) on 2026-10-05.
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

-- Live updates. Committed changes are announced on public Realtime topics (named by an
-- HMAC, so only members learn them; the payload is just table names). atlas_app may not
-- write realtime.messages, so it calls this one function, which runs as its owner and
-- can do nothing but send a broadcast.
create schema atlas_private;
revoke all on schema atlas_private from public;
create function atlas_private.announce(payload jsonb, topic text) returns void
  language sql security definer set search_path = ''
  as $$ select realtime.send(payload, 'changed', topic, false) $$;
revoke all on function atlas_private.announce(jsonb, text) from public;
grant usage on schema atlas_private to atlas_app;
grant execute on function atlas_private.announce(jsonb, text) to atlas_app;

-- Connect through the transaction pooler (port 6543) with sslmode=require:
--   postgresql://atlas_app.<project ref>:<password>@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require
