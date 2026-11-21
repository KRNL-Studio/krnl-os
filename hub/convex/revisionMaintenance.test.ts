import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { blocksNode, documentBlocks } from './lib/document';
import { OLD_HISTORY_BYTES, RECENT_HISTORY_MS } from './lib/revisions';
import { setup, signIn } from '../tests/setup';
import postgres from 'postgres';
import { newId } from '../server/engine/ids';
import { APP_NUMBERS } from '../server/engine/registry';
import { insertDocuments } from '../server/engine/runtime';

test('a week-long 200 KiB diary automatically stays under 48 MiB and protects legacy restore sources', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Long diary' });
  await t.finishAllScheduledFunctions(() => {});
  const body = 'Ordinary diary lessons. '.repeat(10_000).slice(0, 200 * 1024);
  const blocks = documentBlocks(blocksNode([{ id: 'long-diary', type: 'paragraph', content: body }]));
  await owner.action(api.docs.write, { docId, blocks, expectedRevision: 1 });
  const now = Date.now();
  const createdBy = await owner.run(async (ctx) => {
    const doc = (await ctx.db.get('docs', docId))!;
    for (const row of await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .take(100))
      await ctx.db.delete('docRevisions', row._id);
    await ctx.db.patch('docs', docId, { revision: 1000, revisionMaintenanceAt: undefined });
    return doc.createdBy;
  });
  // Seed the repeated payload once on Postgres rather than transferring 200 MiB
  // through 1,000 separate engine inserts. Writes/maintenance still use the real engine.
  const seed = postgres(
    process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres',
    { max: 1, prepare: false },
  );
  try {
    await seed.unsafe(
      `insert into "${t.schema}".documents (id, tbl, creation_time, doc)
      select row_id, 'docRevisions', $3::float8,
        $1::text::jsonb || jsonb_build_object('revision', ord::int, 'createdAt', $3::float8 - (1001 - ord) * 600000)
        || case when ord = 990 then jsonb_build_object('reason', 'Restore revision 100')
           else jsonb_build_object('kind', 'edit') end
      from jsonb_array_elements_text($2::text::jsonb) with ordinality as fixture(row_id, ord)`,
      [
        JSON.stringify({ docId, workspaceId, blocks, createdBy }),
        JSON.stringify(Array.from({ length: 1000 }, () => newId(APP_NUMBERS.docRevisions))),
        now,
      ],
    );
  } finally {
    await seed.end();
  }
  const written = await owner.action(api.docs.write, { docId, mode: 'append', markdown: 'Session rollover' });
  await t.finishAllScheduledFunctions(() => {});
  const raw = await t.run((ctx) =>
    ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .take(1100),
  );
  const bytes = raw.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0);
  expect(bytes).toBeLessThan(48 * 1024 * 1024);
  expect(raw.length).toBeLessThan(240);
  expect(raw.some((row) => row.revision === 1)).toBe(true);
  expect(raw.find((row) => row.revision === 100)?.protected).toBe(true);
  expect(raw.some((row) => row.revision === 990)).toBe(true);
  expect(raw.some((row) => row.revision === written.revision)).toBe(true);
  const oldOrdinary = raw.filter(
    (row) =>
      row.createdAt < now - RECENT_HISTORY_MS &&
      row.revision !== 1 &&
      !row.protected &&
      row.reason !== 'Restore revision 100',
  );
  expect(oldOrdinary.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0)).toBeLessThanOrEqual(
    OLD_HISTORY_BYTES,
  );
  const buckets = oldOrdinary.map((row) => `${row.createdBy}:${Math.floor(row.createdAt / 3_600_000)}`);
  expect(new Set(buckets).size).toBe(buckets.length);
  const live = await owner.action(internal.docsNode.readDocument, { docId });
  expect(live.revision).toBe(written.revision);
  expect(live.markdown).toContain('Session rollover');
  const restored = await owner.action(api.docs.restore, { docId, revision: 100, expectedRevision: live.revision });
  expect(restored.blocks).toEqual(blocks);
  process.stdout.write(
    'Automatic long diary history: ' +
      JSON.stringify({
        snapshots: raw.length,
        bytes,
        oldOrdinaryBytes: oldOrdinary.reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0),
      }) +
      '\n',
  );
}, 120_000);

test('thinning resumes after deleting the boundary of a page of tied snapshots', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Diary' });
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Diary' });
  await t.finishAllScheduledFunctions(() => {});
  const first = await t.run(async (ctx) => {
    const original = await ctx.db.query('docRevisions').withIndex('by_docId_and_revision', (q) => q.eq('docId', docId)).first();
    await ctx.db.patch('docRevisions', original!._id, { createdAt: 0 });
    return original!;
  });
  const ids = Array.from({ length: 136 }, () => newId(APP_NUMBERS.docRevisions)).sort().reverse();
  const latest = ids.pop()!;
  await t.run(() => insertDocuments('docRevisions', [...ids, latest].map((id, i) => ({
    _id: id, _creationTime: 1, docId, workspaceId, revision: i + 2,
    createdAt: id === latest ? 1500 : 1000, createdBy: first.createdBy, kind: 'edit',
  }))));
  await t.mutation(internal.revisionMaintenance.compact, { docId, cutoff: 2000, phase: 'thin' });
  await t.finishAllScheduledFunctions(() => {});
  const kept = await t.run((ctx) =>
    ctx.db.query('docRevisions').withIndex('by_docId_and_revision', (q) => q.eq('docId', docId)).take(137),
  );
  expect(kept.map((row) => row._id)).toEqual([first._id, ids[0], latest]);
});
