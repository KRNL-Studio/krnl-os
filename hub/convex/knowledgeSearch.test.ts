import { expect, test } from 'vitest';
import postgres from 'postgres';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { INDEXED_CHARS, relevance, searchTail } from './lib/knowledge';
import { insertDocuments } from '../server/engine/runtime';
import { SEARCH_INDEX_CHARS } from '../server/engine/sql';
import { backfillSearchTails } from '../scripts/backfill-search-tails';
import type { SearchHit } from './knowledge';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'Knowledge' });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Research' });
  /** Inserts pages directly, so their order and dates are exact. */
  const insert = (pages: { title: string; markdown: string; updatedAt: number }[]) =>
    t.run(async (ctx) => {
      const me = await ctx.db
        .query('members')
        .withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', ws).eq('name', 'Rohit'))
        .unique();
      // Insert the corpus in one engine batch. Each page still gets its own id and creation time.
      return (await insertDocuments(
        'docs',
        pages.map((page) => ({
          workspaceId: ws,
          projectId: project,
          ...page,
          createdBy: me!._id,
          updatedBy: me!._id,
          archived: false,
          status: 'draft',
        })),
      )) as Id<'docs'>[];
    });
  const search = (q: string, numItems = 10, cursor: string | null = null) =>
    owner.query(api.knowledge.search, {
      workspaceId: ws,
      projectId: project,
      q,
      type: 'doc',
      paginationOpts: { numItems, cursor },
    }) as Promise<{ page: SearchHit[]; isDone: boolean; continueCursor: string; truncated: boolean }>;
  return { t, owner, ws, project, insert, search };
}

test('relevance favours a page about the words over a passing mention, and the words together', () => {
  const filler = 'other words here '.repeat(100);
  expect(relevance('quartzline setup: the quartzline runbook', ['quartzline'])).toBeGreaterThan(
    relevance(`${filler} quartzline ${filler}`, ['quartzline']),
  );
  expect(relevance('the release checklist', ['release', 'checklist'])).toBeGreaterThan(
    relevance('release notes, and a separate checklist', ['release', 'checklist']),
  );
  expect(relevance('quartz', ['quartz'])).toBeGreaterThan(relevance('quartzline', ['quartz']));
  expect(relevance('nothing relevant', ['quartz'])).toBe(0);
});

test('search ranks by how well the text matches, not only by date', async () => {
  const { insert, search } = await world();
  const filler = 'meeting notes about many unrelated things '.repeat(60);
  const [about, mention] = await insert([
    {
      title: 'Runbook',
      markdown: 'Quartzline setup. Restart quartzline, then check the quartzline logs.',
      updatedAt: 1_000,
    },
    // Newer, so a date-only order would put it first.
    { title: 'Weekly notes', markdown: `${filler} quartzline ${filler}`, updatedAt: 2_000 },
  ]);
  expect((await search('quartzline')).page.map((hit) => hit.id)).toEqual([about, mention]);
  const [together, apart] = await insert([
    { title: 'Ship', markdown: 'Follow the release checklist before shipping.', updatedAt: 3_000 },
    { title: 'Misc', markdown: `The release went out. ${filler} We should write a checklist.`, updatedAt: 4_000 },
  ]);
  expect((await search('release checklist')).page.map((hit) => hit.id)).toEqual([together, apart]);
});

test('search reports more results while a full pool is unread, and pages reach every match', async () => {
  const { insert, search } = await world();
  // More matches than the first candidate pool (256) holds.
  await insert(
    Array.from({ length: 300 }, (_, i) => ({ title: `Page ${i}`, markdown: `zephyrine ${i}`, updatedAt: i })),
  );
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    // 64 per page: the fourth page ends exactly at the first pool's 256 matches.
    const result = await search('zephyrine', 64, cursor);
    for (const hit of result.page) seen.add(hit.id);
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  expect(seen.size).toBe(300);
}, 60_000);

test('words past the indexed start of a long page are found, including on pages written before tails', async () => {
  expect(INDEXED_CHARS).toBe(SEARCH_INDEX_CHARS);
  const { t, owner, ws, project, insert, search } = await world();
  const long = `${'ordinary prose fills this page '.repeat(5_000)}\n\nThe last section names the bramblewick protocol.\n`;
  expect(long.length).toBeGreaterThan(INDEXED_CHARS);
  expect(searchTail(long)).toContain('bramblewick');
  expect(searchTail('short page')).toBeUndefined();
  const saved = await owner.action(api.knowledge.importDocument, {
    workspaceId: ws,
    projectId: project,
    title: 'Long handbook',
    markdown: long,
    sourceId: 'long',
    sourceHash: 'v1',
  });
  // A page written before tails existed: no searchTail field.
  const [legacy] = await insert([
    { title: 'Old handbook', markdown: long.replace('bramblewick', 'bramblewick legacy'), updatedAt: 1 },
  ]);
  // Newer pages push both out of the recent scan, even its widest pass, so only an index can find them.
  await insert(
    Array.from({ length: 1_030 }, (_, i) => ({ title: `Filler ${i}`, markdown: 'filler', updatedAt: 10 + i })),
  );
  expect((await search('bramblewick')).page.map((hit) => hit.id)).toEqual([saved.docId]);
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { prepare: false, max: 1, onnotice: () => {} });
  try {
    expect(await backfillSearchTails(sql, { schema: t.schema })).toEqual([legacy]);
    expect(await backfillSearchTails(sql, { schema: t.schema, apply: true })).toEqual([legacy]);
    expect(await backfillSearchTails(sql, { schema: t.schema })).toEqual([]);
  } finally {
    await sql.end();
  }
  expect(new Set((await search('bramblewick')).page.map((hit) => hit.id))).toEqual(new Set([saved.docId, legacy]));
}, 60_000);
