// Bring a live database's schema up to date (npm run db:migrate) without blocking writes.
//
// Tables come first, as ddlStatements gives them. Each index is then built with CREATE INDEX
// CONCURRENTLY, one statement at a time and outside any transaction (Postgres refuses it inside
// one). A concurrent build that is interrupted leaves an invalid index behind, which
// `if not exists` would skip for good, so an invalid index is dropped and built again. Safe to
// rerun at any point.
import type { Sql } from 'postgres';
import { ddlStatements } from './sql';

const CREATE = /^create (unique )?index if not exists (\w+) on /i;
const DROP = /^drop index if exists ([\w.]+);$/i;

export async function migrate(sql: Sql<any>, schema = 'atlas', log: (line: string) => void = () => {}) {
  for (const statement of ddlStatements(schema)) {
    const drop = DROP.exec(statement);
    if (drop) {
      await sql.unsafe(`drop index concurrently if exists ${drop[1]}`);
      continue;
    }
    const create = CREATE.exec(statement);
    if (!create) {
      await sql.unsafe(statement);
      continue;
    }
    const name = create[2];
    const [found] = (await sql.unsafe(
      `select i.indisvalid as valid from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`,
      [schema, name],
    )) as unknown as { valid: boolean }[];
    if (found?.valid) continue;
    if (found) {
      log(`rebuilding ${name}: an earlier build was interrupted`);
      await sql.unsafe(`drop index concurrently if exists ${schema}.${name}`);
    } else log(`building ${name}`);
    await sql.unsafe(statement.replace(CREATE, (_m, unique = '') => `create ${unique}index concurrently if not exists ${name} on `));
  }
}
