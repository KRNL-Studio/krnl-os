import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { expect, test } from 'vitest';
import { ddl } from './sql';
import { newId } from './ids';

test('DDL upgrades existing ID indexes to byte order, preserves documents, and is idempotent', async () => {
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', {
    onnotice: () => {},
  });
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const documents = Array.from({ length: 20 }, (_, i) => ({
    id: newId(10016),
    tbl: 'users',
    creation_time: i,
    doc: { name: `User ${i}`, email: 'é@example.com' },
  }));
  try {
    await sql.unsafe(
      `create schema ${schema}; create table ${schema}.documents (id text primary key, tbl text not null, creation_time double precision not null, doc jsonb not null)`,
    );
    await sql`insert into ${sql(schema)}.documents ${sql(documents, 'id', 'tbl', 'creation_time', 'doc')}`;
    await sql.unsafe(ddl(schema));
    await sql.unsafe(ddl(schema));
    const column =
      await sql`select attcollation::regcollation::text as collation from pg_attribute where attrelid = ${`${schema}.documents`}::regclass and attname = 'id'`;
    expect(column[0].collation).toBe('"C"');
    const rows = await sql`select id, doc from ${sql(schema)}.documents order by id`;
    expect(rows.map((r) => r.id)).toEqual(documents.map((r) => r.id).sort());
    expect(rows.every((r) => r.doc.email === 'é@example.com')).toBe(true);
  } finally {
    await sql.unsafe(`drop schema if exists ${schema} cascade`);
    await sql.end();
  }
});
