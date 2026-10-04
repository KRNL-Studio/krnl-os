// Create or update Atlas's tables and indexes in ATLAS_DATABASE_URL (idempotent).
//   ATLAS_DATABASE_URL=... npx tsx scripts/migrate-db.ts
import postgres from 'postgres';
import { ddl } from '../server/engine/sql';

const url = process.env.ATLAS_DATABASE_URL;
if (!url) throw new Error('Set ATLAS_DATABASE_URL');
const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
await sql.unsafe(ddl('atlas'));
const [{ n }] = await sql.unsafe(`select count(*)::int as n from pg_indexes where schemaname = 'atlas'`);
console.log(`atlas schema ready: ${n} indexes`);
const [ok] = await sql.unsafe(`select realtime.send('{"tables":[]}'::jsonb, 'changed', 'atlas-provision-check', false) is null as sent`);
console.log('realtime.send allowed:', ok ? 'yes' : 'no');
await sql.end();
