import { expect, test, vi } from 'vitest';
import { Transform } from '@tiptap/pm/transform';
import { api, internal } from './_generated/api';
import { blocksNode, documentBlocks, parseDocument } from './lib/document';
import { sha256 } from './keys';
import { createDoc } from './docs';
import { setup, signIn } from '../tests/setup';
import { EDIT_SESSION_MS } from './lib/revisions';
import type { Id } from './_generated/dataModel';

async function closeSession(t: ReturnType<typeof setup>, docId: Id<'docs'>) {
  await t.run(async (ctx) => {
    const latest = await ctx.db.query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId)).order('desc').first();
    await ctx.db.patch('docRevisions', latest!._id, { createdAt: Date.now() - EDIT_SESSION_MS });
  });
}

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Editing regression' });
  await t.finishAllScheduledFunctions(() => {});
  const read = () => owner.action(internal.docsNode.readDocument, { docId });
  const first = await read();
  await owner.action(internal.docsNode.writeDocument, {
    docId,
    markdown: 'Starting text',
    expectedRevision: first.revision,
  });
  // Later restore tests need this baseline in a closed session.
  await closeSession(t, docId);
  return { t, owner, workspaceId, docId, read };
}

const replacement = (content: string, text: string) => {
  const doc = parseDocument(content);
  const block = documentBlocks(doc)[0] as { id: string };
  const incoming = blocksNode([{ id: block.id, type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]);
  const tr = new Transform(doc).replaceWith(1, 1 + doc.firstChild!.content.size, incoming.firstChild!.content);
  return { steps: tr.steps.map((step) => JSON.stringify(step.toJSON())), content: JSON.stringify(tr.doc.toJSON()) };
};

test('human steps atomically refresh content, create revisions, and invalidate stale agent writes', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  const snapshot = await owner.query(api.prosemirror.getSnapshot, { id: docId });
  if (snapshot.content === null) throw new Error('Missing seeded document');
  const human = replacement(snapshot.content, 'Human edited the live page');
  await expect(
    owner.mutation(api.prosemirror.submitSteps, {
      id: docId,
      version: before.baseVersion,
      clientId: 'human-editor',
      steps: human.steps,
    }),
  ).resolves.toEqual({ status: 'synced' });
  const current = await read();
  expect(current.revision).toBe(before.revision + 1);
  expect(current.baseVersion).toBe(before.baseVersion + human.steps.length);
  expect(current.markdown).toBe('Human edited the live page\n');
  expect((await owner.query(api.docs.get, { docId }))?.doc.markdown).toBe(current.markdown);
  expect((await owner.query(api.docs.revisions, { docId }))[0]).toMatchObject({
    revision: current.revision,
    markdown: current.markdown,
    reason: 'human edit',
    blocks: current.blocks,
  });
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      markdown: 'Stale replacement',
      expectedRevision: before.revision,
    }),
  ).rejects.toThrow(/Document changed/);
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      markdown: 'Stale replacement',
      baseVersion: before.baseVersion,
    }),
  ).rejects.toThrow(/Document changed/);
  expect((await read()).markdown).toBe(current.markdown);
});

test('replacement and restore require a concurrency guard while append merges the live page', async () => {
  const { owner, docId, read } = await world();
  const initial = await read();
  await expect(
    owner.action(internal.docsNode.writeDocument, { docId, markdown: 'Unguarded replacement' }),
  ).rejects.toThrow(/Replacement requires/);
  await expect(owner.action(api.docs.restore, { docId, revision: initial.revision })).rejects.toThrow(
    /Replacement requires/,
  );
  const appended = await owner.action(internal.docsNode.writeDocument, {
    docId,
    markdown: 'Appended text',
    mode: 'append',
  });
  expect(appended.markdown).toBe('Starting text\n\nAppended text\n');
  const restored = await owner.action(api.docs.restore, {
    docId,
    revision: initial.revision,
    expectedRevision: appended.revision,
  });
  expect(restored.markdown).toBe(initial.markdown);
  expect(restored.blocks).toEqual(initial.blocks);
  expect(restored.revision).toBe(appended.revision + 1);
});

test('the final commit rechecks device revocation and rolls back content and revisions', async () => {
  const { t, owner, workspaceId, docId, read } = await world();
  const { key, id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Regression device' });
  const tokenHash = await sha256(key);
  const agent = 'regression-agent';
  await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  const before = await t.action(internal.docsNode.readDocument, { docId, tokenHash, agent });
  const authorized = await t.mutation(internal.prosemirror.authorizeDocument, { docId, tokenHash, agent, edit: true });
  const pending = replacement(authorized.content, 'Must never commit');
  await owner.mutation(api.keys.revoke, { keyId });
  await expect(
    t.mutation(internal.prosemirror.commitDocument, {
      docId,
      tokenHash,
      agent,
      expectedRevision: before.revision,
      baseVersion: before.baseVersion,
      ...pending,
    }),
  ).rejects.toThrow(/key|revoked|device/i);
  const after = await read();
  expect(after.markdown).toBe(before.markdown);
  expect(after.revision).toBe(before.revision);
});

test('rich blocks keep stable IDs and exact media, table and toggle kinds through write/read/restore', async () => {
  const { t, owner, docId, read } = await world();
  const before = await read();
  const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
  const blocks = [
    {
      id: 'toggle',
      type: 'toggleListItem',
      content: text('Details'),
      children: [{ id: 'child', type: 'paragraph', content: text('Nested content') }],
    },
    {
      id: 'table',
      type: 'table',
      content: {
        type: 'tableContent',
        headerRows: 1,
        rows: [{ cells: [text('Header'), text('Value')] }, { cells: [text('Item'), text('Two')] }],
      },
    },
    ...['file', 'audio', 'video', 'image'].map((type) => ({
      id: type,
      type,
      props: { url: `https://example.com/${type}`, name: type, caption: 'Caption' },
    })),
  ];
  const normalized = documentBlocks(blocksNode(blocks));
  const written = await owner.action(internal.docsNode.writeDocument, {
    docId,
    blocks,
    expectedRevision: before.revision,
  });
  expect(written.blocks).toEqual(normalized);
  expect((await read()).blocks).toEqual(normalized);
  await closeSession(t, docId);
  const markdownCopy = await owner.action(internal.docsNode.writeDocument, {
    docId,
    markdown: written.markdown,
    expectedRevision: written.revision,
  });
  // A plain table is written as a readable GFM table, so its block ID is the one part a
  // Markdown round trip renews, as for paragraphs and headings. Kinds and content are exact.
  expect(written.markdown).toContain('| Header | Value |');
  expect(
    (markdownCopy.blocks as { id: string; type: string }[]).map((b) => (b.type === 'table' ? { ...b, id: 'table' } : b)),
  ).toEqual(normalized);
  const changed = await owner.action(internal.docsNode.writeDocument, {
    docId,
    markdown: 'Replacement',
    expectedRevision: markdownCopy.revision,
  });
  const restored = await owner.action(api.docs.restore, {
    docId,
    revision: written.revision,
    expectedRevision: changed.revision,
  });
  expect(restored.blocks).toEqual(normalized);
});

test('a delayed seed cannot overwrite imported rich content', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  const written = await owner.action(internal.docsNode.writeDocument, {
    docId,
    blocks: [
      { id: 'import-file', type: 'file', props: { url: 'https://example.com/reference.pdf', name: 'reference.pdf' } },
    ],
    expectedRevision: before.revision,
  });
  await owner.action(internal.docsNode.seed, { docId, markdown: 'Delayed empty seed' });
  expect(await read()).toMatchObject({
    revision: written.revision,
    baseVersion: written.baseVersion,
    blocks: written.blocks,
  });
});

test('the first document seed preserves a successor saved before initialization', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Seed ordering' });
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const docId = await owner.run((ctx) => createDoc(ctx, me, { title: 'Original' }, { seed: false }));
  const successorId = await owner.mutation(api.docs.create, { workspaceId, title: 'Successor' });

  // Start the real seed after the metadata commit, without depending on the scheduler's timing.
  expect((await owner.query(api.docs.get, { docId }))!.doc.revision).toBeUndefined();
  await owner.mutation(api.knowledge.updateMetadata, { docId, supersededBy: successorId });
  expect((await owner.query(api.knowledge.details, { docId }))!.successor?._id).toBe(successorId);
  await owner.action(internal.docsNode.seed, { docId, markdown: 'Initial content' });

  const details = (await owner.query(api.knowledge.details, { docId }))!;
  expect(details.successor?._id).toBe(successorId);
  expect(details.doc).toMatchObject({ revision: 1, status: 'draft', supersededBy: successorId });
  expect((await owner.action(internal.docsNode.readDocument, { docId })).markdown).toBe('Initial content\n');
});

test('snapshot uploads cannot replace accepted content or advance the live version', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  const unrelated = JSON.stringify(
    blocksNode([{ id: 'unaccepted', type: 'paragraph', content: 'Unaccepted snapshot' }]).toJSON(),
  );
  await expect(
    owner.mutation(api.prosemirror.submitSnapshot, { id: docId, version: before.baseVersion, content: unrelated }),
  ).rejects.toThrow(/Snapshot does not match/);
  await expect(
    owner.mutation(api.prosemirror.submitSnapshot, { id: docId, version: before.baseVersion + 1, content: unrelated }),
  ).rejects.toThrow(/Snapshot does not match/);
  expect(await read()).toMatchObject({
    revision: before.revision,
    baseVersion: before.baseVersion,
    blocks: before.blocks,
  });
});

test('unsupported rich fields and duplicate block IDs are rejected without changing a page', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      blocks: [{ type: 'paragraph', props: { silentlyDropped: true } }],
      expectedRevision: before.revision,
    }),
  ).rejects.toThrow(/Invalid paragraph property/);
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      blocks: [
        { id: 'duplicate', type: 'paragraph' },
        { id: 'duplicate', type: 'paragraph' },
      ],
      expectedRevision: before.revision,
    }),
  ).rejects.toThrow(/unique/);
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      blocks: [
        {
          type: 'table',
          content: {
            type: 'tableContent',
            rows: [{ cells: [{ type: 'tableCell', props: { silentlyDropped: true }, content: [] }] }],
          },
        },
      ],
      expectedRevision: before.revision,
    }),
  ).rejects.toThrow(/Unknown document content field/);
  expect((await read()).revision).toBe(before.revision);
});

test('human edit permission is checked again in the final commit', async () => {
  const { t, owner, workspaceId, docId, read } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const human = await signIn(t, 'Sam');
  await human.mutation(api.rooms.enter, { code: display });
  const memberId = (await human.query(api.workspaces.get, { workspaceId }))!.me._id;
  const authorized = await human.mutation(internal.prosemirror.authorizeDocument, { docId, edit: true });
  const pending = replacement(authorized.content, 'Should not commit after access changed');
  await owner.mutation(api.members.setAccess, {
    memberId,
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'view' },
  });
  await expect(
    human.mutation(internal.prosemirror.commitDocument, {
      docId,
      expectedRevision: authorized.revision,
      baseVersion: authorized.baseVersion,
      ...pending,
    }),
  ).rejects.toThrow(/cannot edit/i);
  await expect(
    human.action(api.docs.write, { docId, markdown: 'Read-only write', expectedRevision: authorized.revision }),
  ).rejects.toThrow(/cannot edit/i);
  expect((await read()).revision).toBe(authorized.revision);
});

test('creation validates the full document ancestry and allows exactly 32 levels', async () => {
  const { t, owner, workspaceId, docId } = await world();
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const chain = await owner.run(async (ctx) => {
    let parent = docId;
    for (let depth = 2; depth <= 32; depth++)
      parent = await createDoc(ctx, me, { title: `Level ${depth}`, parentId: parent }, { seed: false });
    return parent;
  });
  await expect(owner.mutation(api.docs.create, { workspaceId, parentId: chain, title: 'Level 33' })).rejects.toThrow(
    /nesting limit/i,
  );
  // Archived alone, as before subpages went with their page, so the chain under it stays open.
  await t.run((ctx) => ctx.db.patch('docs', docId, { archived: true }));
  await expect(
    owner.mutation(api.docs.create, { workspaceId, parentId: docId, title: 'Archived parent' }),
  ).rejects.toThrow(/archived/i);
  await expect(
    owner.mutation(api.docs.create, { workspaceId, parentId: chain, title: 'Archived ancestor' }),
  ).rejects.toThrow(/ancestor/i);
  await t.run(async (ctx) => {
    await ctx.db.patch('docs', docId, { archived: false, parentId: chain });
  });
  await expect(owner.mutation(api.docs.create, { workspaceId, parentId: docId, title: 'Cycle' })).rejects.toThrow(
    /cycle|nesting limit/i,
  );
});

test('a title edit keeps approval but ends the imported source baseline', async () => {
  const { owner, docId } = await world();
  await owner.run(async (ctx) => {
    const doc = (await ctx.db.get('docs', docId))!;
    await ctx.db.patch('docs', docId, {
      status: 'approved',
      reviewedAt: Date.now(),
      reviewedBy: doc.updatedBy,
      sourceId: 'source',
      sourceHash: 'hash',
      sourceRevision: doc.revision,
      sourceBaseVersion: 2,
    });
  });
  await owner.mutation(api.docs.update, { docId, title: 'Renamed by a human' });
  const result = (await owner.query(api.docs.get, { docId }))!.doc;
  expect(result.title).toBe('Renamed by a human');
  expect(result.status).toBe('approved');
  expect(result.reviewedAt).toBeDefined();
  expect(result.reviewedBy).toBeDefined();
  expect(result.sourceRevision).toBeUndefined();
  expect(result.sourceBaseVersion).toBeUndefined();
});

test('archived documents remain readable and exportable while edits stay closed', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  await owner.mutation(api.docs.update, { docId, archived: true });
  expect(await read()).toMatchObject({ revision: before.revision, markdown: before.markdown, blocks: before.blocks });
  expect((await owner.action(api.knowledge.exportPage, { docId })).doc.archived).toBe(true);
  await expect(
    owner.action(api.docs.write, { docId, markdown: 'Archived edit', expectedRevision: before.revision }),
  ).rejects.toThrow(/No such doc/);
});

test('concurrent appends merge and concurrent guarded replacements accept only one writer', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  await Promise.all(
    ['One', 'Two'].map((markdown) => owner.action(api.docs.write, { docId, markdown, mode: 'append' })),
  );
  const appended = await read();
  expect(appended.revision).toBe(before.revision + 2);
  expect(appended.markdown).toContain('Starting text');
  expect(appended.markdown.match(/One/g)).toHaveLength(1);
  expect(appended.markdown.match(/Two/g)).toHaveLength(1);
  const replacements = await Promise.allSettled(
    ['First winner', 'Second winner'].map((markdown) =>
      owner.action(api.docs.write, { docId, markdown, expectedRevision: appended.revision }),
    ),
  );
  expect(replacements.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(replacements.filter((result) => result.status === 'rejected')).toHaveLength(1);
  expect((await read()).revision).toBe(appended.revision + 1);
});

test('standard Markdown types and formatting are accepted by the real editor schema', async () => {
  const { owner, docId, read } = await world();
  const before = await read();
  const markdown =
    '#### Heading\n\n**bold**, *italic*, ~~strike~~ and `code`.\n\n- [x] done\n\n> quote\n\n```ts\nconst x = 1;\n```\n\n---\n';
  const result = await owner.action(api.docs.write, { docId, markdown, expectedRevision: before.revision });
  expect(result.markdown).toBe(markdown);
  expect(result.blocks.map((block) => (block as { type: string }).type)).toEqual([
    'heading',
    'paragraph',
    'checkListItem',
    'quote',
    'codeBlock',
    'divider',
  ]);
});

test('device document reads do not touch activity state', async () => {
  const { t, owner, workspaceId, docId } = await world();
  const { key, id: keyId } = await owner.mutation(api.keys.create, {
    workspaceId,
    label: 'Read-only activity regression',
  });
  const tokenHash = await sha256(key);
  const agent = 'read-only-agent';
  await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  await t.run((ctx) => ctx.db.patch('apiKeys', keyId, { lastUsedAt: 0 }));
  t.notices.length = 0;
  await t.action(internal.docsNode.readDocument, { docId, tokenHash, agent });
  expect((await t.run((ctx) => ctx.db.get('apiKeys', keyId)))?.lastUsedAt).toBe(0);
  expect(t.notices).toEqual([]);
});

test('block validation accepts zero-prototype objects and rejects inherited schema names', () => {
  const props = Object.assign(Object.create(null), { textColor: 'blue' });
  const styles = Object.assign(Object.create(null), { bold: true });
  const block = Object.assign(Object.create(null), {
    id: 'zero-prototype',
    type: 'paragraph',
    props,
    content: [Object.assign(Object.create(null), { type: 'text', text: 'Preserved', styles })],
  });
  expect(documentBlocks(blocksNode([block]))[0]).toMatchObject({
    id: 'zero-prototype',
    type: 'paragraph',
    props: { textColor: 'blue' },
    content: [{ type: 'text', text: 'Preserved', styles: { bold: true } }],
  });
  expect(() => blocksNode([{ type: 'constructor' }])).toThrow(/Unsupported block type/);
  expect(() =>
    blocksNode([{ type: 'paragraph', props: Object.assign(Object.create(null), { constructor: 'ignored' }) }]),
  ).toThrow(/Invalid paragraph property/);
});

test('edits and historical restores reset superseded pages to draft without stale review authority', async () => {
  const { owner, workspaceId, docId, read } = await world();
  const initial = await read();
  const { me } = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const successor = await owner.run((ctx) => createDoc(ctx, me, { title: 'Successor' }, { seed: false }));
  const supersede = async () => {
    await owner.mutation(api.knowledge.updateMetadata, { docId, status: 'in_review' });
    await owner.mutation(api.knowledge.updateMetadata, {
      docId,
      status: 'approved',
      expectedRevision: (await owner.query(api.docs.get, { docId }))!.doc.revision,
    });
    await owner.mutation(api.knowledge.updateMetadata, { docId, status: 'superseded', supersededBy: successor });
    expect((await owner.query(api.docs.get, { docId }))?.doc).toMatchObject({
      status: 'superseded',
      reviewedBy: me._id,
      reviewedAt: expect.any(Number),
      supersededBy: successor,
    });
  };
  const expectDraft = async () => {
    const doc = (await owner.query(api.docs.get, { docId }))!.doc;
    expect(doc.status).toBe('draft');
    expect(doc.reviewedAt).toBeUndefined();
    expect(doc.reviewedBy).toBeUndefined();
    expect(doc.supersededBy).toBeUndefined();
  };
  await supersede();
  const beforeEdit = await read();
  const edited = await owner.action(api.docs.write, {
    docId,
    markdown: 'New draft content',
    expectedRevision: beforeEdit.revision,
  });
  await expectDraft();
  await supersede();
  const beforeRestore = await read();
  const restored = await owner.action(api.docs.restore, {
    docId,
    revision: initial.revision,
    expectedRevision: beforeRestore.revision,
  });
  expect(restored.markdown).toBe(initial.markdown);
  expect(restored.blocks).toEqual(initial.blocks);
  expect(edited.revision).toBe(beforeEdit.revision + 1);
  expect(restored.revision).toBe(beforeRestore.revision + 1);
  await expectDraft();
});

test('steps past the retention window are dropped once a newer edit lands; the page still reads and steps behind the window do not', async () => {
  const { owner, docId, read } = await world();
  for (const markdown of ['Edit one', 'Edit two']) {
    const current = await read();
    await owner.action(internal.docsNode.writeDocument, { docId, markdown, expectedRevision: current.revision });
  }
  await expect(owner.query(api.prosemirror.getSteps, { id: docId, version: 1 })).resolves.toMatchObject({ steps: expect.any(Array) });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 15 * 24 * 3600_000);
    const current = await read();
    await owner.action(internal.docsNode.writeDocument, { docId, markdown: 'Much later', expectedRevision: current.revision });
  } finally {
    vi.useRealTimers();
  }
  await expect(owner.query(api.prosemirror.getSteps, { id: docId, version: 1 })).rejects.toThrow(/Missing steps/);
  expect((await read()).markdown).toContain('Much later');
});

test('one person typing keeps one revision per editing session while guards still advance', async () => {
  const { t, owner, docId, read } = await world();
  const before = await read();
  const typeText = async (text: string) => {
    const live = await read();
    const snapshot = await owner.query(api.prosemirror.getSnapshot, { id: docId });
    const edit = replacement(snapshot.content!, text);
    await owner.mutation(api.prosemirror.submitSteps, {
      id: docId,
      version: live.baseVersion,
      clientId: 4242,
      steps: edit.steps,
    });
  };
  const rows = () => owner.query(api.docs.revisions, { docId });
  const stored = (await rows()).length;
  for (const text of ['H', 'He', 'Hel', 'Hell', 'Hello']) await typeText(text);
  const after = await read();
  // Every batch advances the revision, so a stale expectedRevision is still refused.
  expect(after.revision).toBe(before.revision + 5);
  const history = await rows();
  expect(history).toHaveLength(stored + 1);
  expect(history[0]).toMatchObject({ revision: after.revision, markdown: 'Hello\n', reason: 'human edit' });
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      markdown: 'Stale',
      expectedRevision: before.revision + 1,
    }),
  ).rejects.toThrow(/changed/);
  // The write API has the same human caller, so it shares the editor's session.
  const agent = await owner.action(internal.docsNode.writeDocument, {
    docId,
    markdown: 'Agent line',
    expectedRevision: after.revision,
  });
  await typeText('Person again');
  expect(await rows()).toHaveLength(stored + 1);
  // After the session window, the same person's edits are a new snapshot too.
  await t.run(async (ctx) => {
    const latest = await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .order('desc')
      .first();
    await ctx.db.patch('docRevisions', latest!._id, { createdAt: Date.now() - 11 * 60_000 });
  });
  await typeText('Much later');
  expect(await rows()).toHaveLength(stored + 2);
  expect((await read()).revision).toBe(agent.revision + 2);
});

test('the first tracked edit of a page from before revisions keeps its prior content', async () => {
  const { t, owner, docId, read } = await world();
  const legacy = await read();
  await t.run(async (ctx) => {
    for (const row of await ctx.db
      .query('docRevisions')
      .withIndex('by_docId_and_revision', (q) => q.eq('docId', docId))
      .take(100))
      await ctx.db.delete('docRevisions', row._id);
    await ctx.db.patch('docs', docId, { revision: undefined });
  });
  await owner.action(internal.docsNode.writeDocument, { docId, markdown: 'First tracked', expectedRevision: 0 });
  const history = await owner.query(api.docs.revisions, { docId });
  expect(history.map((row) => [row.revision, row.markdown])).toEqual([
    [2, 'First tracked\n'],
    [1, legacy.markdown],
  ]);
});
