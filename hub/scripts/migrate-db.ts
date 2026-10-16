// Create or update Atlas's tables and indexes in ATLAS_DATABASE_URL (idempotent, and safe to
// rerun after an interrupted run: see server/engine/migrate.ts).
//   ATLAS_DATABASE_URL=... npx tsx scripts/migrate-db.ts
import postgres from 'postgres';
import { migrate } from '../server/engine/migrate';

const url = process.env.ATLAS_DATABASE_URL;
if (!url) throw new Error('Set ATLAS_DATABASE_URL');
const sql = postgres(url, { prepare: false, max: 1, onnotice: () => {} });
await migrate(sql, 'atlas', (line) => console.log(line));
const [{ n }] = await sql.unsafe(`select count(*)::int as n from pg_indexes where schemaname = 'atlas'`);
console.log(`atlas schema ready: ${n} indexes`);
// Change notices go through atlas_private.announce_private (supabase/atlas-provision.sql).
let warned = '';
const probe = postgres(url, { prepare: false, max: 1, onnotice: (n) => (warned = n.message) });
await probe.unsafe(`select atlas_private.announce_private('{"tables":[]}'::jsonb, 'atlas-provision-check')`);
await probe.end();
console.log(warned ? `change notices FAIL: ${warned}` : 'change notices: ok');
await sql.end();
