// Copy the bytes of stored files from Postgres to R2, then (separately) remove the Postgres copies.
// Runbook: docs/go-live.md, "Moving file storage to R2".
//
//   npm run files:migrate-to-r2 -- --dry-run          what would be copied; changes nothing
//   npm run files:migrate-to-r2                       copy and verify; changes metadata, keeps Postgres bytes
//   npm run files:migrate-to-r2 -- --purge-postgres   remove Postgres bytes already verified in R2
//
// Needs ATLAS_DATABASE_URL, the R2_* variables and, if not `atlas`, ATLAS_SCHEMA.
import postgres from 'postgres';
import { blobsFromEnv, r2ConfigFromEnv } from '../server/blobs';
import { migrateFilesToR2, purgePostgres } from '../server/files-migrate';

const FLAGS = new Set(['--dry-run', '--purge-postgres']);
const args = process.argv.slice(2);
for (const arg of args) if (!FLAGS.has(arg)) throw new Error(`Unknown option ${arg}. Options: --dry-run, --purge-postgres`);
const dryRun = args.includes('--dry-run');
const purge = args.includes('--purge-postgres');

const url = process.env.ATLAS_DATABASE_URL;
if (!url) throw new Error('Set ATLAS_DATABASE_URL');
const schema = process.env.ATLAS_SCHEMA ?? 'atlas';
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`Invalid ATLAS_SCHEMA: ${schema}`);
if (!r2ConfigFromEnv(process.env)) throw new Error('Set R2_BUCKET, R2_ACCOUNT_ID (or R2_ENDPOINT), R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY first');

const sql = postgres(url, { prepare: false, max: 2, onnotice: () => {} });
try {
  const blobs = blobsFromEnv(process.env, sql, schema);
  const options = { sql, schema, blobs, dryRun, log: (line: string) => console.error(line) };
  const summary = purge ? await purgePostgres(options) : await migrateFilesToR2(options);
  console.log(JSON.stringify({ mode: purge ? 'purge-postgres' : 'copy-to-r2', dryRun, ...summary }, null, 2));
  if (summary.problems) process.exitCode = 1;
} finally {
  await sql.end();
}
