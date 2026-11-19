// Postgres cannot store U+0000 in jsonb, and a write carrying it failed with "unsupported Unicode escape sequence".
// In production that was a knowledge import of a file with a NUL in its text, twice on 29 Oct. Every write drops it.
import { expect, test } from 'vitest';
import { api } from '../../convex/_generated/api';
import { setup, signIn } from '../../tests/setup';
import { insertDocuments, replaceDocuments } from './runtime';

const NUL = '\0';

test('a NUL in text is dropped on every kind of write, instead of failing it', async () => {
  const t = setup();
  const owner = await signIn(t, 'Nul');
  // Insert, through an ordinary mutation.
  const workspaceId = await owner.mutation(api.workspaces.create, { name: `KR${NUL}NL` });
  // Patch.
  await owner.mutation(api.workspaces.update, { workspaceId, name: `KRNL${NUL} OS` });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Notes' });
  expect((await t.run((ctx) => ctx.db.get('workspaces', workspaceId)))!.name).toBe('KRNL OS');

  // The action that failed in production: a page imported from a file.
  const { docId } = await owner.action(api.knowledge.importDocument, {
    workspaceId,
    projectId,
    title: `Imported${NUL} page`,
    markdown: `Text pulled from a file${NUL}${NUL} keeps going.`,
    sourceId: 'nul-file',
    sourceHash: 'v1',
  });
  const doc = (await t.run((ctx) => ctx.db.get('docs', docId)))!;
  expect(doc.title).toBe('Imported page');
  expect(JSON.stringify(doc)).not.toContain('\\u0000');

  // Replace, a scheduled function's arguments, and the bulk paths databases use (a few rows, and COPY for 500).
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Rows' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Row' }] });
  const by = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const change = (i: number) => ({
    workspaceId,
    databaseId,
    rowId: ids[0],
    propertyId: 'title',
    before: `was${NUL}${i}`,
    after: null,
    by,
    at: i,
    batchId: 'nul',
  });
  await t.run(async (ctx) => {
    const { _id, _creationTime, ...ws } = (await ctx.db.get('workspaces', workspaceId))!;
    await ctx.db.replace('workspaces', workspaceId, { ...ws, name: `Replaced${NUL}` });
    await ctx.scheduler.runAfter(3_600_000, api.workspaces.update, { workspaceId, name: `Later${NUL}` });
    await insertDocuments('databaseChanges', [change(1), change(2)]);
    await insertDocuments(
      'databaseChanges',
      Array.from({ length: 500 }, (_, i) => change(i + 10)),
    );
    const row = (await ctx.db.get('databaseRows', ids[0]))!;
    await replaceDocuments('databaseRows', [{ ...row, searchText: `row${NUL}` }]);
  });
  const stored = await t.run(async (ctx) => ({
    workspace: (await ctx.db.get('workspaces', workspaceId))!.name,
    job: (await ctx.db.system.query('_scheduled_functions').collect()).find((j) =>
      JSON.stringify(j.args).includes('Later'),
    )!.args[0].name,
    changes: (await ctx.db.query('databaseChanges').collect())
      .filter((c: { batchId?: string }) => c.batchId === 'nul')
      .map((c: { before: string }) => c.before),
    row: (await ctx.db.get('databaseRows', ids[0]))!.searchText,
  }));
  expect(stored.workspace).toBe('Replaced');
  expect(stored.job).toBe('Later');
  expect(stored.changes).toHaveLength(502);
  expect(stored.changes.every((b: string) => /^was\d+$/.test(b))).toBe(true);
  expect(stored.row).toBe('row');
});
