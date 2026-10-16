// Creates (or drops) the verify instance's schema on the local test Postgres, with the same DDL
// `npm run db:migrate` runs. Called by atlas-verify.mjs with `node --import tsx`, from hub/.
//   node --import tsx provision.mts <database url> <schema> [--drop]
import { createRequire } from 'node:module';
import path from 'node:path';
import { ddl } from '../../../hub/server/engine/sql';

const hub = path.resolve(import.meta.dirname, '../../../hub');
const postgres = createRequire(path.join(hub, 'package.json'))('postgres') as typeof import('postgres').default;

const [url, schema, flag] = process.argv.slice(2);
if (!url || !/^atlas_verify_[a-z0-9]+$/.test(schema ?? '')) throw new Error('usage: provision.mts <url> <atlas_verify_*> [--drop]');
const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  if (flag === '--drop') await sql.unsafe(`drop schema if exists ${schema} cascade`);
  else await sql.unsafe(ddl(schema));
} finally {
  await sql.end();
}
