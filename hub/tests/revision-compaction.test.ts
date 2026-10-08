import { afterEach, expect, test, vi } from 'vitest';
import postgres from 'postgres';
import { api, internal } from '../convex/_generated/api';
import { blocksNode, documentBlocks, documentMarkdown } from '../convex/lib/document';
import { revisionContent, retainedRevisions } from '../convex/lib/revisions';
import { compactRevisions, compactSnapshot, main } from '../scripts/compact-revisions';
import { setup, signIn } from './setup';

afterEach(() => vi.restoreAllMocks());

test('hourly thinning protects first/latest, authors, restore events, sources and status checkpoints', () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({
    revision: i + 1,
    createdBy: i % 2 ? 'b' : 'a',
    createdAt: i * 60_000,
    kind: 'edit' as 'edit' | 'restore' | 'status',
    reason: 'edit',
    restoredFrom: undefined as number | undefined,
  }));
  rows[5] = { ...rows[5], kind: 'restore', reason: 'Restore revision 3' };
  rows[7] = { ...rows[7], kind: 'restore', reason: 'Archive content restore' };
  rows[9] = { ...rows[9], kind: 'restore', restoredFrom: 4 };
  rows[10] = { ...rows[10], kind: 'status' };
  expect([...retainedRevisions(rows)].sort((a, b) => a - b)).toEqual([1, 3, 4, 6, 8, 10, 11, 14, 15]);
  expect([...retainedRevisions([])]).toEqual([]);
  expect([...retainedRevisions([rows[0]])]).toEqual([1]);
  // UTC-hour buckets use the original session start, not its last edit.
  expect(
    [
      ...retainedRevisions([
        { ...rows[0], updatedAt: 3_599_999 },
        { ...rows[0], revision: 2, createdAt: 3_590_000, updatedAt: 3_600_000 },
        { ...rows[0], revision: 3, createdAt: 3_600_001 },
      ]),
    ].sort((a, b) => a - b),
  ).toEqual([1, 2, 3]);
});

test('snapshot thinning keeps rich IDs and props, differing legacy Markdown and Markdown-only history', () => {
  const blocks = documentBlocks(
    blocksNode([
      {
        id: 'styled',
        type: 'paragraph',
        props: { textColor: 'red', textAlignment: 'center' },
        content: [{ type: 'text', text: 'Exact', styles: { bold: true, backgroundColor: 'blue' } }],
        children: [{ id: 'nested', type: 'paragraph', content: 'Nested' }],
      },
      {
        id: 'table',
        type: 'table',
        content: {
          type: 'tableContent',
          headerRows: 1,
          columnWidths: [160],
          rows: [{ cells: [[{ type: 'text', text: 'Header', styles: {} }]] }],
        },
      },
    ]),
  );
  const metadata = { docId: 'd', revision: 1, createdBy: 'a', createdAt: 0 };
  const markdown = documentMarkdown(blocksNode(blocks));
  const compact = compactSnapshot({ ...metadata, blocks, markdown });
  expect(compact.markdown).toBeUndefined();
  expect(revisionContent(compact)).toMatchObject({ blocks, markdown });
  const onlyMarkdown = { ...metadata, markdown: '# Legacy\n' };
  expect(compactSnapshot(onlyMarkdown)).toBe(onlyMarkdown);
  const differing = { ...metadata, blocks, markdown: 'Old converter text' };
  expect(compactSnapshot(differing)).toBe(differing);
});

test('51 legacy growing appends dry-run unchanged, then compact idempotently with exact restores', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Seeded diary' });
  await t.finishAllScheduledFunctions(() => {});
  const body = 'Diary entry with useful lessons and ordinary text. '.repeat(5000).slice(0, 200 * 1024);
  const finalDoc = blocksNode([{ id: 'diary-block', type: 'paragraph', content: body }]);
  const finalBlocks = documentBlocks(finalDoc);
  await owner.action(api.docs.write, { docId, blocks: finalBlocks, expectedRevision: 1 });
  const start = Date.UTC(2026, 9, 8, 21);
  await owner.run(async (ctx) => {
    const doc = (await ctx.db.get('docs', docId))!;
    for (const row of await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .take(100))
      await ctx.db.delete('docRevisions', row._id);
    for (let i = 1; i <= 51; i++) {
      const node = blocksNode([
        { id: 'diary-block', type: 'paragraph', content: body.slice(0, Math.ceil((body.length * i) / 51)) },
      ]);
      await ctx.db.insert('docRevisions', {
        docId,
        workspaceId,
        revision: i,
        createdBy: doc.createdBy,
        createdAt: start + ((i - 1) * 9 * 3_600_000) / 50,
        markdown: documentMarkdown(node),
        blocks: documentBlocks(node),
        reason: 'Agent document edit',
      });
    }
    await ctx.db.patch('docs', docId, { revision: 51 });
  });
  const url = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    const liveBefore = await owner.action(internal.docsNode.readDocument, { docId });
    const historyBefore = await owner.query(api.docs.revisions, { docId });
    const dry = await compactRevisions(sql, { schema: t.schema });
    expect(dry[0].beforeCount).toBe(51);
    expect(dry[0].afterCount).toBe(11); // First plus the latest state in each of ten UTC hours.
    expect(dry[0].removedRevisions).toHaveLength(40);
    expect(await owner.query(api.docs.revisions, { docId })).toEqual(historyBefore);
    expect(dry[0].afterBytes).toBeLessThan(dry[0].beforeBytes / 6);
    // Exercise the CLI default too: it must not write without --apply.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await main(['--schema', t.schema, '--doc', docId]);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).mode).toBe('dry-run');
    expect(await owner.query(api.docs.revisions, { docId })).toEqual(historyBefore);
    log.mockRestore();
    const applyLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    await main(['--schema', t.schema, '--doc', docId, '--apply']);
    const applied = JSON.parse(String(applyLog.mock.calls.at(-1)?.[0])).reports;
    applyLog.mockRestore();
    expect(applied).toEqual(dry);
    const after = await owner.query(api.docs.revisions, { docId });
    expect(after).toHaveLength(11);
    expect(after[0]).toMatchObject({ revision: 51, blocks: finalBlocks, markdown: documentMarkdown(finalDoc) });
    expect(after.at(-1)?.revision).toBe(1);
    expect(await owner.action(internal.docsNode.readDocument, { docId })).toEqual(liveBefore);
    const again = await compactRevisions(sql, { schema: t.schema, apply: true });
    expect(again[0].removedRevisions).toEqual([]);
    expect(again[0].shrunkRevisions).toEqual([]);
    expect(again[0].beforeBytes).toBe(dry[0].afterBytes);
    const restored = await owner.action(api.docs.restore, { docId, revision: 1, expectedRevision: 51 });
    expect(restored.blocks).toEqual(historyBefore.at(-1)?.blocks);
    const latestRestored = await owner.action(api.docs.restore, {
      docId,
      revision: 51,
      expectedRevision: restored.revision,
    });
    expect(latestRestored.blocks).toEqual(finalBlocks);
    process.stdout.write(
      'Seeded diary compaction: ' + JSON.stringify({ ...dry[0], documentId: '(test fixture)' }) + '\n',
    );
    const legacy = { markdown: documentMarkdown(finalDoc), blocks: finalBlocks };
    process.stdout.write(
      '200 KiB revision content bytes: ' +
        JSON.stringify({
          before: Buffer.byteLength(JSON.stringify(legacy)),
          after: Buffer.byteLength(JSON.stringify({ blocks: finalBlocks })),
        }) +
        '\n',
    );
  } finally {
    await sql.end();
  }
});

test('compaction rejects malformed schema names and incomplete CLI flags before making changes', async () => {
  await expect(main(['--aply'])).rejects.toThrow(/Unknown or incomplete/);
  await expect(main(['--schema'])).rejects.toThrow(/Unknown or incomplete/);
  const sql = postgres('postgres://postgres:postgres@127.0.0.1:54332/postgres');
  try {
    await expect(compactRevisions(sql, { schema: 'atlas; drop schema atlas' })).rejects.toThrow(/Invalid schema/);
  } finally {
    await sql.end();
  }
});
