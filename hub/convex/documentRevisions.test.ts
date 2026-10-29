import { afterEach, expect, test, vi } from 'vitest';
import { Transform } from '@tiptap/pm/transform';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { blocksNode, parseDocument } from './lib/document';
import { EDIT_SESSION_MS } from './lib/revisions';
import { setup, signIn } from '../tests/setup';
import type { Id } from './_generated/dataModel';

type ToolResult = {
  documentId: Id<'docs'>;
  revision: number;
  baseVersion: number;
};

afterEach(() => vi.restoreAllMocks());

test('legacy Markdown-only snapshots remain listed and restorable through human and agent APIs', async () => {
  const { t, owner, docId, call, read, created } = await world();
  await t.run(async (ctx) => {
    const original = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId).eq('revision', created.revision))
      .unique();
    await ctx.db.patch('docRevisions', original!._id, { blocks: undefined, markdown: '# Legacy\n\nKept text\n' });
  });
  const exact = await owner.query(api.knowledge.revisions, {
    docId,
    revision: created.revision,
    paginationOpts: { numItems: 1, cursor: null },
  });
  expect(exact.page[0].markdown).toBe('# Legacy\n\nKept text\n');
  const changed = await call('claude-code@diary', 'doc_write', { id: docId, mode: 'append', markdown: 'New' });
  const human = await owner.action(api.docs.restore, {
    docId,
    revision: created.revision,
    expectedRevision: changed.revision,
  });
  expect(human.markdown).toBe('# Legacy\n\nKept text\n');
  const current = await read();
  const agent = await call('claude-code@diary', 'doc_restore', {
    id: docId,
    revision: created.revision,
    expectedRevision: current.revision,
    baseVersion: current.baseVersion,
  });
  expect(agent.revision).toBe(human.revision + 1);
  expect((await read()).markdown).toBe(human.markdown);
});

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Diary tests' });
  const tokenHash = await sha256(key);
  for (const agent of ['claude-code@diary', 'codex@diary'])
    await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  const call = (agent: string, action: string, args: Record<string, unknown>) =>
    t.action(internal.knowledgeTransport.call, { tokenHash, agent, action, args }) as Promise<ToolResult>;
  const created = await call('claude-code@diary', 'doc_write', { title: 'Diary', markdown: 'Initial entry', create: true });
  const docId = created.documentId;
  const read = () => t.action(internal.docsNode.readDocument, { docId, tokenHash, agent: 'claude-code@diary' });
  const history = () => owner.query(api.docs.revisions, { docId });
  return { t, owner, docId, created, call, read, history };
}

// 51 growing appends take 20 s here and longer on a busy machine; storage and guards are what is checked (KOB-131).
test('51 growing agent appends keep storage bounded while every accepted guard advances', async () => {
  const { t, docId, call, read, history, created } = await world();
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let previous: Pick<ToolResult, 'revision' | 'baseVersion'> = await read();
  for (let i = 0; i < 51; i++) {
    now += 60_000;
    const written = await call('claude-code@diary', 'doc_write', {
      id: docId,
      mode: 'append',
      markdown: `Entry ${i}: ` + 'diary text '.repeat(365),
      expectedRevision: previous.revision,
      baseVersion: previous.baseVersion,
    });
    expect(written.revision).toBe(previous.revision + 1);
    expect(written.baseVersion).toBeGreaterThan(previous.baseVersion);
    previous = written;
    // Each append schedules a compaction. On a busy machine it ran into the next append until that gave up.
    await t.finishInProgressScheduledFunctions();
  }
  const current = await read();
  expect(current.revision).toBe(created.revision + 51);
  expect(current.markdown).toContain('Entry 50:');
  const saved = await history();
  expect(saved).toHaveLength(7); // Initial checkpoint plus six fixed sessions.
  expect(saved[0].revision).toBe(current.revision);
  expect(saved.at(-1)?.revision).toBe(created.revision);
  const raw = await t.run((ctx) =>
    ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .take(100),
  );
  expect(raw.every((row) => row.markdown === undefined)).toBe(true);
  const bytes = raw.reduce((n, row) => n + Buffer.byteLength(JSON.stringify(row)), 0);
  expect(bytes).toBeLessThan(7 * Buffer.byteLength(JSON.stringify(current.blocks)));
  await expect(
    call('claude-code@diary', 'doc_write', {
      id: docId,
      markdown: 'Stale',
      expectedRevision: current.revision - 1,
    }),
  ).rejects.toThrow(/changed/);
  await expect(
    call('claude-code@diary', 'doc_write', {
      id: docId,
      markdown: 'Stale',
      baseVersion: current.baseVersion - 1,
    }),
  ).rejects.toThrow(/changed/);
  const missing = created.revision + 2; // An intermediate token from the first editing session.
  expect(saved.some((row) => row.revision === missing)).toBe(false);
  await expect(
    call('claude-code@diary', 'doc_restore', {
      id: docId,
      revision: missing,
      expectedRevision: current.revision,
    }),
  ).rejects.toThrow(/No such document revision/);
}, 120_000);

test('session starts stay fixed, reasons do not fragment history, and documents are independent', async () => {
  const { owner, docId, call, read, history } = await world();
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const write = (reason: string) => owner.action(api.docs.write, { docId, mode: 'append', markdown: reason, reason });
  const first = await write('one');
  now += EDIT_SESSION_MS - 1;
  const second = await write('different reason');
  expect(await history()).toHaveLength(2);
  expect((await history())[0]).toMatchObject({
    revision: second.revision,
    createdAt: now - EDIT_SESSION_MS + 1,
    updatedAt: now,
  });
  now++;
  const third = await write('exact window boundary');
  expect(await history()).toHaveLength(3);
  expect((await history())[1].revision).toBe(second.revision);
  expect(third.revision).toBe(first.revision + 2);
  const other = await call('claude-code@diary', 'doc_write', { title: 'Other', markdown: 'Independent', create: true });
  await call('claude-code@diary', 'doc_write', { id: other.documentId, mode: 'append', markdown: 'Elsewhere' });
  await write('same document session');
  expect(await history()).toHaveLength(3);
  expect((await read()).markdown).toContain('same document session');
});

test("two agents reject each other's stale tokens, keep author boundaries, and merge unguarded appends", async () => {
  const { docId, call, read, history } = await world();
  const before = await read();
  const results = await Promise.allSettled(
    ['claude-code@diary', 'codex@diary'].map((agent) =>
      call(agent, 'doc_write', {
        id: docId,
        markdown: agent,
        expectedRevision: before.revision,
        baseVersion: before.baseVersion,
      }),
    ),
  );
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
  const winner = results[0].status === 'fulfilled' ? 'claude-code@diary' : 'codex@diary';
  const loser = winner === 'claude-code@diary' ? 'codex@diary' : 'claude-code@diary';
  const fresh = await read();
  await call(loser, 'doc_write', {
    id: docId,
    mode: 'append',
    markdown: 'fresh loser',
    expectedRevision: fresh.revision,
  });
  expect(await history()).toHaveLength(3);
  const current = await read();
  await expect(
    call(winner, 'doc_write', { id: docId, markdown: 'stale', baseVersion: fresh.baseVersion }),
  ).rejects.toThrow(/changed/);
  await call(loser, 'doc_write', {
    id: docId,
    mode: 'append',
    markdown: 'same author',
    baseVersion: current.baseVersion,
  });
  expect(await history()).toHaveLength(3);
  await Promise.all(
    ['claude-code@diary', 'codex@diary'].map((agent) =>
      call(agent, 'doc_write', {
        id: docId,
        mode: 'append',
        markdown: `unguarded ${agent}`,
      }),
    ),
  );
  const appended = await read();
  expect(appended.markdown).toContain('unguarded claude-code@diary');
  expect(appended.markdown).toContain('unguarded codex@diary');
});

test('restores, status transitions and the edit after each have separate retained checkpoints', async () => {
  const { owner, docId, call, read, history, created } = await world();
  const first = await call('claude-code@diary', 'doc_write', { id: docId, mode: 'append', markdown: 'Later' });
  const restored = await call('claude-code@diary', 'doc_restore', {
    id: docId,
    revision: created.revision,
    expectedRevision: first.revision,
    baseVersion: first.baseVersion,
  });
  expect(restored.revision).toBe(first.revision + 1);
  expect((await history())[0]).toMatchObject({ kind: 'restore', restoredFrom: created.revision });
  const afterRestore = await call('claude-code@diary', 'doc_write', { id: docId, mode: 'append', markdown: 'After restore' });
  expect(await history()).toHaveLength(4);
  await owner.mutation(api.knowledge.updateMetadata, {
    docId,
    status: 'in_review',
    expectedRevision: afterRestore.revision,
  });
  const inReview = await read();
  expect(inReview.revision).toBe(afterRestore.revision + 1);
  expect(inReview.baseVersion).toBe(afterRestore.baseVersion);
  await owner.mutation(api.knowledge.updateMetadata, {
    docId,
    status: 'in_review',
    expectedRevision: inReview.revision,
  });
  expect((await read()).revision).toBe(inReview.revision);
  await owner.mutation(api.knowledge.updateMetadata, {
    docId,
    status: 'approved',
    expectedRevision: inReview.revision,
  });
  expect((await owner.query(api.docs.get, { docId }))?.doc.reviewedBy).toBeDefined();
  expect((await history())[0].kind).toBe('status');
  await expect(
    call('claude-code@diary', 'doc_write', { id: docId, markdown: 'stale status', expectedRevision: inReview.revision }),
  ).rejects.toThrow(/changed/);
  const approved = await read();
  await call('claude-code@diary', 'doc_write', {
    id: docId,
    mode: 'append',
    markdown: 'New draft',
    expectedRevision: approved.revision,
  });
  expect(await history()).toHaveLength(7);
  expect((await owner.query(api.docs.get, { docId }))?.doc).toMatchObject({ status: 'draft' });
  expect((await owner.query(api.docs.get, { docId }))?.doc.reviewedBy).toBeUndefined();
});

test('a human editor and human write API share a session; empty step batches do not advance guards', async () => {
  const { owner, docId, read, history } = await world();
  const before = await read();
  await owner.mutation(api.prosemirror.submitSteps, {
    id: docId,
    version: before.baseVersion,
    clientId: 'human',
    steps: [],
  });
  expect((await read()).revision).toBe(before.revision);
  for (const text of ['H', 'He', 'Hello']) {
    const current = await read();
    const snapshot = await owner.query(api.prosemirror.getSnapshot, { id: docId });
    const live = parseDocument(snapshot.content!);
    const incoming = blocksNode([{ id: 'human', type: 'paragraph', content: text }]);
    const tr = new Transform(live).replaceWith(1, 1 + live.firstChild!.content.size, incoming.firstChild!.content);
    await owner.mutation(api.prosemirror.submitSteps, {
      id: docId,
      version: current.baseVersion,
      clientId: 'human',
      steps: tr.steps.map((s) => JSON.stringify(s.toJSON())),
    });
  }
  const typed = await read();
  await owner.action(api.docs.write, { docId, mode: 'append', markdown: 'API edit', expectedRevision: typed.revision });
  expect(await history()).toHaveLength(2);
  expect((await read()).revision).toBe(before.revision + 4);
});
