import { expect, test } from 'vitest';

// Postgres prints a float with 15 significant digits when `extra_float_digits` is 0, and the
// engine builds its cursors from what it reads. Row creation times differ by 0.001 ms, so they
// print alike and an export cursor built on them rewinds into the previous page (KOB-34: 143
// entries for 141 rows). This file opens its own connections with that setting. It must load the
// test harness after the variable is changed, hence the dynamic imports.
const base = process.env.ATLAS_TEST_DATABASE_URL!;
process.env.ATLAS_TEST_DATABASE_URL = `${base}${base.includes('?') ? '&' : '?'}extra_float_digits=0`;
const { api } = await import('./_generated/api');
const { setup, signIn } = await import('../tests/setup');

test('the JSON export lists every row once when it takes more than one page', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Archive' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  const created: string[] = [];
  // Batches of 68 put the end of the first page inside a batch, where creation times print alike.
  for (let batch = 0; batch < 3; batch++) {
    const { ids } = await owner.mutation(api.databases.rowsAdd, {
      databaseId,
      rows: Array.from({ length: 68 }, (_, i) => ({ title: `Lead ${batch}-${i}` })),
    });
    created.push(...ids);
  }

  const exported: string[] = [];
  let pages = 0;
  let cursor: string | undefined;
  do {
    const page = await owner.query(api.databaseExport.archivePage, { databaseId, cursor });
    pages += 1;
    exported.push(...page.rows.map((row: { _id: string }) => row._id));
    if (pages === 1) {
      expect(page.database).toBeDefined();
      // A row added while the export is running is picked up once, in its place at the end.
      const added = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Late lead' }] });
      created.push(...added.ids);
    } else {
      expect(page.database).toBeUndefined();
    }
    cursor = page.cursor ?? undefined;
  } while (cursor);

  expect(pages).toBe(3);
  expect(new Set(exported).size).toBe(exported.length);
  expect(exported).toEqual(created);
});

test('the JSON export refuses a cursor it did not issue', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Archive' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
  await expect(owner.query(api.databaseExport.archivePage, { databaseId, cursor: '{"not":"a sequence"}' })).rejects.toThrow(
    /cursor is not valid/,
  );
});
