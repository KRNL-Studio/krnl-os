import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { ALL_EDIT } from './lib/access';
import { searchFor, updateMetadataFor, type SearchHit } from './knowledge';
import { richText } from './lib/knowledge';
import { sha256 } from './keys';
import postgres from 'postgres';
import { recordUpload } from '../server/engine/runtime';

afterEach(() => vi.unstubAllEnvs());

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'Knowledge' });
  const project = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Research' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws, perms: ALL_EDIT });
  const priya = await signIn(t, 'Priya');
  const sam = await signIn(t, 'Sam');
  await priya.mutation(api.rooms.enter, { code: display });
  await sam.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const member = (name: string) => members.find((row) => row.member.name === name)!.member;
  const folder = await owner.mutation(api.folders.create, { projectId: project, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [member('Priya')._id] });
  const importDoc = (sourceId: string, extra: Record<string, unknown> = {}, who = owner) =>
    who.action(api.knowledge.importDocument, {
      workspaceId: ws,
      projectId: project,
      title: 'Knowledge page',
      markdown: 'Initial content',
      sourceId,
      sourceHash: 'v1',
      ...extra,
    });
  return { t, owner, ws, project, priya, sam, folder, member, importDoc };
}

async function allSearch(who: Awaited<ReturnType<typeof signIn>>, args: Record<string, unknown>) {
  const hits: { id: string; type: string; snippet: string; url: string; citation: { id: string } }[] = [];
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (let i = 0; i < 1000; i++) {
    const result: { page: SearchHit[]; isDone: boolean; continueCursor: string } = await who.query(
      api.knowledge.search,
      { ...(args.projectId ? {} : { workspace: true }), ...args, paginationOpts: { numItems: 7, cursor } } as never,
    );
    expect(result.page.length).toBeLessThanOrEqual(7);
    hits.push(...result.page);
    if (result.isDone) return hits;
    expect(result.continueCursor).toBeTruthy();
    expect(seen.has(result.continueCursor)).toBe(false);
    seen.add(result.continueCursor);
    cursor = result.continueCursor;
  }
  throw new Error('Search did not finish');
}

test('search traverses the full corpus without duplicate or discarded matches, with bound cursors', async () => {
  const { t, owner, ws, project, sam, member } = await world();
  const expected = await t.run(async (ctx) => {
    const ids: string[] = [];
    for (let i = 0; i < 237; i++) {
      const id = await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: project,
        title: `Planning ${i}`,
        markdown: i % 2 ? 'riverboat forecasting' : 'Nonmatching content',
        createdBy: member('Rohit')._id,
        updatedBy: member('Rohit')._id,
        updatedAt: Date.now(),
        archived: false,
      });
      if (i % 2) ids.push(id);
    }
    return ids;
  });
  const hits = await allSearch(owner, { workspaceId: ws, q: 'RIVER fore', type: 'doc' });
  expect(hits.map((hit) => hit.id).sort()).toEqual(expected.sort());
  expect(new Set(hits.map((hit) => hit.id)).size).toBe(hits.length);
  expect(
    hits.every((hit) => hit.snippet.includes('riverboat') && hit.citation.id === hit.id && hit.url.endsWith(hit.id)),
  ).toBe(true);
  expect(await allSearch(owner, { workspaceId: ws, q: 'iverboat', type: 'doc' })).toEqual([]);
  const first = await owner.query(api.knowledge.search, {
    workspaceId: ws,
    workspace: true,
    q: 'river',
    paginationOpts: { numItems: 1, cursor: null },
  });
  await expect(
    owner.query(api.knowledge.search, {
      workspaceId: ws, workspace: true,
      q: 'forecast',
      paginationOpts: { numItems: 1, cursor: first.continueCursor },
    }),
  ).rejects.toThrow('Invalid knowledge cursor');
  await expect(
    sam.query(api.knowledge.search, {
      workspaceId: ws, workspace: true,
      q: 'river',
      paginationOpts: { numItems: 1, cursor: first.continueCursor },
    }),
  ).rejects.toThrow('Invalid knowledge cursor');
  await expect(
    owner.query(api.knowledge.search, { workspaceId: ws, workspace: true, q: 'river', paginationOpts: { numItems: 101, cursor: null } }),
  ).rejects.toThrow('Page size');
});

test('shared search checks each feature, project and inherited folder before returning a citation', async () => {
  const { t, owner, ws, project, priya, sam, folder, importDoc } = await world();
  const parent = await importDoc('hidden', { folderId: folder, title: 'Cobalt private' }, priya);
  const child = await importDoc('hidden-child', { parentId: parent.docId, title: 'Cobalt child' }, priya);
  const visibleDoc = await importDoc('open', { title: 'Cobalt public' });
  const channel = await priya.mutation(api.channels.create, {
    workspaceId: ws,
    projectId: project,
    folderId: folder,
    name: 'private',
  });
  await priya.mutation(api.messages.send, { channelId: channel, body: 'cobalt hidden chat' });
  const workspaceChannel = await owner.mutation(api.channels.create, { workspaceId: ws, name: 'public' });
  const message = await owner.mutation(api.messages.send, { channelId: workspaceChannel, body: 'cobalt public chat' });
  const issue = await owner.mutation(api.issues.create, {
    projectId: project,
    title: 'Ticket',
    description: 'Cobalt only in description',
  });
  const hiddenIssue = await priya.mutation(api.issues.create, {
    projectId: project,
    folderId: folder,
    title: 'Cobalt private ticket',
  });
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: project, name: 'Board' });
  await t.run(async (ctx) =>
    ctx.db.patch('boards', board, {
      board: JSON.stringify({ cards: [{ components: [{ type: 'text', text: 'Cobalt inside board card' }] }] }),
    }),
  );
  const hits = await allSearch(sam, { workspaceId: ws, q: 'cobalt' });
  expect(hits.map((hit) => hit.id).sort()).toEqual([visibleDoc.docId, message, issue.id, board].sort());
  expect(hits.map((hit) => hit.type).sort()).toEqual(['board', 'doc', 'issue', 'message']);
  expect(hits.map((hit) => hit.id)).not.toContain(child.docId);
  expect(hits.map((hit) => hit.id)).not.toContain(hiddenIssue.id);
  const projectHits = await allSearch(sam, { workspaceId: ws, projectId: project, q: 'cobalt' });
  expect(projectHits.map((hit) => hit.id)).not.toContain(message);
  expect(await sam.query(api.knowledge.details, { docId: parent.docId })).toBeNull();
  await expect(sam.action(api.knowledge.exportPage, { docId: parent.docId })).rejects.toThrow(/cannot read|No such/);
});

test('board search replays pending text edits, additions and deletions without exposing hidden malformed boards', async () => {
  const { t, owner, sam, ws, project, folder, member } = await world();
  const board = await owner.mutation(api.boards.create, { workspaceId: ws, projectId: project, name: 'Live board' });
  await t.run((ctx) =>
    ctx.db.patch('boards', board, {
      board: JSON.stringify({
        cards: [{ id: 'c1', components: [{ id: 'k1', kind: 'text', text: 'Obsolete content' }] }],
      }),
    }),
  );
  const append = async (op: unknown) =>
    t.run((ctx) =>
      ctx.db.insert('boardOps', {
        boardId: board,
        hid: crypto.randomUUID(),
        by: member('Rohit')._id,
        label: 'Edit',
        op: JSON.stringify(op),
        inv: '{"type":"noop"}',
      }),
    );
  await append({ type: 'patchComponent', cardId: 'c1', cmpId: 'k1', patch: { text: 'Cobalt replacement' } });
  await append({
    type: 'createCard',
    parentId: null,
    card: { id: 'c2', components: [{ id: 'k2', kind: 'bullets', items: ['Fresh cobalt addition'] }] },
  });
  expect((await allSearch(sam, { workspaceId: ws, q: 'cobalt', type: 'board' })).map((hit) => hit.id)).toEqual([board]);
  expect(await allSearch(sam, { workspaceId: ws, q: 'obsolete', type: 'board' })).toEqual([]);
  expect((await allSearch(sam, { workspaceId: ws, q: 'addition', type: 'board' })).map((hit) => hit.id)).toEqual([
    board,
  ]);
  await append({ type: 'deleteCard', cardId: 'c2' });
  expect(await allSearch(sam, { workspaceId: ws, q: 'addition', type: 'board' })).toEqual([]);
  const hidden = await owner.mutation(api.boards.create, {
    workspaceId: ws,
    projectId: project,
    folderId: folder,
    name: 'Hidden',
  });
  await t.run((ctx) => ctx.db.patch('boards', hidden, { board: '{malformed' }));
  expect((await allSearch(sam, { workspaceId: ws, q: 'cobalt', type: 'board' })).map((hit) => hit.id)).toEqual([board]);
  await append({ type: 'futureUnsupportedTextOp' });
  await expect(allSearch(sam, { workspaceId: ws, q: 'cobalt', type: 'board' })).rejects.toThrow(
    'Unsupported board change',
  );
});

test('board search reads snapshots at the accepted nesting limit', async () => {
  const { owner, sam, ws, project } = await world();
  const metadata = '['.repeat(200) + '0' + ']'.repeat(200);
  const board = await owner.mutation(api.boards.create, {
    workspaceId: ws, projectId: project, name: 'Deep board',
    board: `{"cards":[{"id":"card","components":[{"type":"text","text":"Cobalt survey"}]}],"metadata":${metadata}}`,
  });
  const matches = await allSearch(sam, { workspaceId: ws, q: 'cobalt', type: 'board' });
  expect(matches).toMatchObject([{ id: board, citation: { title: 'Deep board' } }]);
  expect(await allSearch(sam, { workspaceId: ws, q: 'unrelated' })).toEqual([]);
});

test('page filtering follows a child folder even when its parent is outside this page', async () => {
  const { owner, ws, project, folder, importDoc } = await world();
  const parent = await importDoc('parent', { folderId: folder });
  const child = await importDoc('child', {
    parentId: parent.docId,
    title: 'Child',
    docType: 'procedure',
    tags: ['guide'],
    reviewDueAt: 123,
  });
  const first = await owner.query(api.knowledge.page, {
    workspaceId: ws,
    projectId: project,
    folderIds: [folder],
    docType: 'procedure',
    tag: 'guide',
    paginationOpts: { numItems: 1, cursor: null },
  });
  expect(first.page.map((doc) => doc._id)).toEqual([child.docId]);
  expect(first.page[0].effectiveFolderId).toBe(folder);
  expect(first.page[0]).not.toHaveProperty('blocks');
  expect(first.page[0]).not.toHaveProperty('markdown');
  expect(first.page[0].excerpt).toContain('Initial content');
  expect(first.page[0].reviewDueAt).toBe(123);
  await expect(
    owner.query(api.knowledge.page, {
      workspaceId: ws,
      projectId: project,
      folderId: null,
      paginationOpts: { numItems: 1, cursor: first.continueCursor },
    }),
  ).rejects.toThrow('Invalid knowledge cursor');
});

test('rich import/export uses live PM, records atomic revisions, and never schedules a destructive seed', async () => {
  const { t, owner, importDoc } = await world();
  const blocks = [
    {
      id: 'heading-id',
      type: 'heading',
      props: { level: 2 },
      content: [{ type: 'text', text: 'Exact heading', styles: { bold: true } }],
    },
    {
      id: 'table-id',
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [
          {
            cells: [[{ type: 'text', text: 'Exact cell', styles: {} }], [{ type: 'text', text: 'Other', styles: {} }]],
          },
        ],
      },
    },
  ];
  const first = await importDoc('rich', { markdown: undefined, blocks });
  await t.finishAllScheduledFunctions(() => {});
  const exported = await owner.action(api.knowledge.exportPage, { docId: first.docId });
  expect(exported.revision).toBe(1);
  expect(exported.baseVersion).toBe(1);
  expect(exported.blocks[0]).toMatchObject(blocks[0]);
  expect(exported.blocks[1]).toMatchObject({
    id: 'table-id',
    type: 'table',
    content: {
      rows: [
        {
          cells: [
            { type: 'tableCell', content: [{ type: 'text', text: 'Exact cell', styles: {} }] },
            { type: 'tableCell', content: [{ type: 'text', text: 'Other', styles: {} }] },
          ],
        },
      ],
    },
  });
  expect(exported.doc.blocks).toEqual(exported.blocks);
  const live = await owner.action(internal.docsNode.readDocument, { docId: first.docId });
  expect(live.blocks).toEqual(exported.blocks);
  const repeated = await importDoc('rich', { markdown: undefined, blocks });
  expect(repeated).toEqual({ ...first, changed: false });
  const history = await owner.query(api.knowledge.revisions, {
    docId: first.docId,
    paginationOpts: { numItems: 20, cursor: null },
  });
  expect(history.page.map((row) => row.revision)).toEqual([1]);
  expect(history.page[0].blocks).toBeUndefined();
  expect(history.page[0].markdown).toBeUndefined();
  expect(history.page[0].excerpt).toContain('Exact cell');
  expect(history.page[0].blockCount).toBe(2);
  expect(history.page[0].createdByLabel).toBe('Rohit');
  const exact = await owner.query(api.knowledge.revisions, {
    docId: first.docId,
    revision: 1,
    paginationOpts: { numItems: 1, cursor: null },
  });
  expect(exact.page[0].blocks).toEqual(exported.blocks);
});

test('an agent reads a file attached to a doc it can see, and not one it cannot', async () => {
  const { t, owner, ws, folder, member, importDoc } = await world();
  const open = await importDoc('file-open', { title: 'Brief' });
  const hidden = await importDoc('file-hidden', { title: 'Private brief', folderId: folder });
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  try {
    const attach = async (name: string, docId: Id<'docs'>) => {
      await sql`insert into ${sql(t.schema)}.files(id, content, content_type, size) values (${name}, ${Buffer.from('pdf')}, 'application/pdf', 3)`;
      return t.run(async (ctx) => {
        const storageId = (await recordUpload({
          path: name,
          store: 'postgres',
          key: name,
          workspaceId: ws,
          owner: 'unused-owner',
          size: 3,
          sha256: 'test',
          contentType: 'application/pdf',
        })) as Id<'_storage'>;
        await ctx.db.insert('docMedia', {
          workspaceId: ws,
          docId,
          storageId,
          name,
          size: 3,
          contentType: 'application/pdf',
          createdBy: member('Rohit')._id,
        });
        return storageId;
      });
    };
    const shown = await attach('file-read-a', open.docId);
    const kept = await attach('file-read-b', hidden.docId);
    const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Files' });
    const tokenHash = await sha256(key);
    await t.mutation(internal.agentApi.call, { tokenHash, agent: 'reader', action: 'checkin', args: {} });
    const read = (storageId: string) =>
      t.query(internal.agentApi.read, { tokenHash, agent: 'reader', action: 'file_read', args: { storageId } }) as Promise<{
        result: any;
      }>;
    // It used to throw on every call: a storage id was normalised as an app table's.
    expect((await read(shown)).result).toMatchObject({ url: expect.any(String) });
    await expect(read(kept)).rejects.toThrow("No access to that file");
    await expect(read('not-a-file')).rejects.toThrow('No such file');
  } finally {
    await sql.end();
  }
});

test('local agent knowledge wrappers return complete cursor aliases and validate untyped tool input', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', undefined);
  vi.stubEnv('VERCEL', undefined);
  vi.stubEnv('ATLAS_MCP_DEV_ORIGIN', 'http://127.0.0.1:5173');
  const { t, owner, ws, project, importDoc } = await world();
  const doc = await importDoc('agent-page', { title: 'Agent manual', markdown: 'A cobalt manual' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Wrapper test' });
  const tokenHash = await sha256(key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'reader', action: 'checkin', args: {} });
  const read = (action: string, args: Record<string, unknown>) =>
    t.query(internal.agentApi.read, { tokenHash, agent: 'reader', action, args }) as Promise<{ result: any }>;
  const search = (await read('knowledge_search', { query: 'cobalt', type: 'doc', project, limit: 1 })).result;
  expect(search.results.map((hit: { id: string }) => hit.id)).toEqual([doc.docId]);
  // One compact list: each entry's url and revision are its citation.
  expect(search).not.toHaveProperty('page');
  expect(search.results[0]).toMatchObject({ type: 'doc', title: 'Agent manual', revision: expect.any(Number), status: 'draft' });
  expect(search.results[0].url).toBe(`http://127.0.0.1:5173/w/${ws}/p/${project}/docs/${doc.docId}`);
  const fetched = (await read('knowledge_fetch', { id: `doc:${doc.docId}` })).result;
  expect(fetched).toMatchObject({ id: `doc:${doc.docId}`, title: 'Agent manual', url: search.results[0].url });
  expect(fetched.text).toBe('# Agent manual\n\nA cobalt manual\n');
  expect(search.isDone).toBe(true);
  expect(search.nextCursor).toBeNull();
  const library = (await read('docs_page', { project, limit: 1 })).result;
  expect(library.documents[0].id).toBe(doc.docId);
  expect(library.documents[0].excerpt).toContain('cobalt');
  expect((await read('doc_revisions', { id: doc.docId })).result.revisions).toHaveLength(1);
  await expect(read('knowledge_search', { query: 'cobalt', type: 'private-history' })).rejects.toThrow('Invalid type');
  await expect(read('docs_page', { limit: '100' })).rejects.toThrow('limit must be an integer');
  await expect(read('docs_page', { status: 'published' })).rejects.toThrow('Invalid status');
  await expect(
    t.mutation(internal.agentApi.call, {
      tokenHash,
      agent: 'reader',
      action: 'doc_metadata',
      args: { id: doc.docId, tags: ['good', 42] },
    }),
  ).rejects.toThrow('tags must be an array');
});

test('remote OAuth tools use current human grants, scoped allowlists and no approval authority', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const { t, owner, ws, project, folder, member, importDoc } = await world();
  const doc = await importDoc('remote-visible', { title: 'Cobalt public' });
  const hidden = await importDoc('remote-hidden', { title: 'Cobalt private', folderId: folder });
  const { grantId, readHash, writeHash } = await t.run(async (ctx) => {
    const userId = member('Sam').userId!;
    const grant = {
      clientId: 'test-client',
      userId,
      memberId: member('Sam')._id,
      workspaceId: ws,
      resource: 'https://atlas.test/api/mcp',
      createdAt: Date.now(),
    };
    const readGrantId = await ctx.db.insert('mcpGrants', { ...grant, scope: 'read' });
    const grantId = await ctx.db.insert('mcpGrants', { ...grant, scope: 'write' });
    const readHash = 'remote-read-hash',
      writeHash = 'remote-write-hash';
    await ctx.db.insert('mcpTokens', {
      grantId: readGrantId,
      tokenHash: readHash,
      kind: 'access',
      expiresAt: Date.now() + 60_000,
      family: 'read',
    });
    await ctx.db.insert('mcpTokens', {
      grantId,
      tokenHash: writeHash,
      kind: 'access',
      expiresAt: Date.now() + 60_000,
      family: 'write',
    });
    return { grantId, readHash, writeHash };
  });
  const remoteRead = (action: string, args: unknown, tokenHash = readHash) =>
    t.query(internal.agentApi.remoteRead, { tokenHash, action, args }) as Promise<any>;
  const remoteCall = (action: string, args: unknown, tokenHash = writeHash) =>
    t.mutation(internal.agentApi.remoteCall, { tokenHash, action, args });
  const before = await t.run((ctx) =>
    ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws).eq('kind', 'agent'))
      .take(100),
  );
  const search = await remoteRead('knowledge_search', {
    query: 'cobalt',
    project,
    type: 'doc',
    origin: 'https://caller.invalid',
  });
  expect(search.results.map((hit: { id: string }) => hit.id)).toEqual([doc.docId]);
  const relativeUrl = `/w/${ws}/p/${project}/docs/${doc.docId}`;
  expect(search.results[0].url).toBe(`https://atlas.test${relativeUrl}`);
  const browserSearch = await owner.query(api.knowledge.search, {
    workspaceId: ws,
    projectId: project,
    q: 'cobalt',
    type: 'doc',
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect(browserSearch.page.find((hit: SearchHit) => hit.id === doc.docId)?.url).toBe(relativeUrl);
  await expect(remoteRead('doc_details', { id: hidden.docId })).rejects.toThrow('No doc');
  await expect(remoteRead('history_session', { id: 'x' })).rejects.toThrow('unavailable');
  await expect(remoteCall('doc_metadata', { id: doc.docId, tags: ['remote'] }, readHash)).rejects.toThrow(
    'write scope',
  );
  const original = await remoteRead('doc_details', { id: doc.docId });
  await remoteCall('doc_metadata', {
    id: doc.docId, tags: ['remote'], status: 'in_review', expectedMetadataVersion: original.doc.metadataVersion ?? 0,
  });
  await expect(remoteCall('doc_metadata', { id: doc.docId, status: 'approved' })).rejects.toThrow(
    'A person must approve knowledge in KRNL OS',
  );
  await expect(remoteRead('docs_page', [])).rejects.toThrow('arguments must be an object');
  const after = await t.run((ctx) =>
    ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws).eq('kind', 'agent'))
      .take(100),
  );
  expect(after).toEqual(before);
  expect((await owner.query(api.knowledge.details, { docId: doc.docId }))?.doc.tags).toEqual(['remote']);
  await t.run(async (ctx) => {
    const grant = await ctx.db
      .query('grants')
      .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', member('Sam')._id).eq('projectId', undefined))
      .unique();
    await ctx.db.patch('grants', grant!._id, { perms: { ...grant!.perms, docs: 'none' } });
  });
  expect((await remoteRead('knowledge_search', { query: 'cobalt', type: 'doc' })).results).toEqual([]);
  await expect(remoteCall('doc_metadata', { id: doc.docId, tags: ['stale'] })).rejects.toThrow('No doc');
  await t.run((ctx) => ctx.db.patch('mcpGrants', grantId, { revokedAt: Date.now() }));
  await expect(remoteCall('doc_metadata', { id: doc.docId })).rejects.toThrow('invalid or expired');
});

test('title lookup resolves exact matches beyond 500 docs and never treats a saturated or hidden match as new', async () => {
  const { t, owner, ws, project, folder, member, importDoc } = await world();
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Title lookup' });
  const tokenHash = await sha256(key),
    agent = 'title-reader';
  await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  const call = (action: string, args: Record<string, unknown>) =>
    t.action(internal.knowledgeTransport.call, { tokenHash, agent, action, args }) as Promise<any>;
  const early = await importDoc('early-title', { title: 'Early Legacy Page' });
  expect((await call('doc_read', { title: 'early legacy page', project })).id).toBe(early.docId);
  await t.run(async (ctx) => {
    for (let index = 0; index < 501; index++) {
      await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: project,
        title: `Filler ${index}`,
        markdown: '',
        createdBy: member('Rohit')._id,
        updatedBy: member('Rohit')._id,
        updatedAt: Date.now(),
        archived: false,
      });
    }
  });
  const late = await importDoc('late-title', { title: 'Beyond Scan Page', markdown: 'Original late page' });
  const hidden = await importDoc('hidden-title', {
    title: 'Hidden Beyond Scan',
    folderId: folder,
    markdown: 'Secret body must stay private',
  });
  expect((await call('doc_read', { title: 'Beyond Scan Page', project })).id).toBe(late.docId);
  await expect(
    call('doc_write', { title: 'Beyond Scan Page', project, markdown: 'Unguarded replacement' }),
  ).rejects.toThrow('Replacement requires');
  const updated = await call('doc_write', {
    title: 'Beyond Scan Page',
    project,
    markdown: 'Guarded replacement',
    expectedRevision: late.revision,
  });
  expect(updated).toMatchObject({ id: late.docId, created: false, revision: late.revision + 1 });
  const reread = await call('doc_read', { id: late.docId });
  expect(reread.id).toBe(late.docId);
  expect(reread.markdown).toContain('Guarded replacement');
  for (const title of ['early legacy page', 'beyond scan page', 'Entirely New Page']) {
    await expect(call('doc_write', { title, project, markdown: 'Must not create' })).rejects.toThrow(
      'use a document ID from docs_page',
    );
  }
  await expect(call('doc_read', { title: 'Hidden Beyond Scan', project })).rejects.toThrow('No doc');
  await expect(
    call('doc_write', {
      title: 'Hidden Beyond Scan',
      project,
      markdown: 'Must not duplicate private page',
      expectedRevision: hidden.revision,
    }),
  ).rejects.toThrow('use a document ID from docs_page');
  await expect(
    t.mutation(internal.agentApi.prepareDocWrite, {
      tokenHash,
      agent,
      args: { title: 'Hidden Beyond Scan', project, markdown: 'Legacy duplicate attempt' },
    }),
  ).rejects.toThrow('use a document ID from docs_page');
  const stored = await t.run(async (ctx) => ({
    late: await ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_title', (q: any) => q.eq('workspaceId', ws).eq('title', 'Beyond Scan Page'))
      .take(10),
    hidden: await ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_title', (q: any) => q.eq('workspaceId', ws).eq('title', 'Hidden Beyond Scan'))
      .take(10),
    new: await ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_title', (q: any) => q.eq('workspaceId', ws).eq('title', 'Entirely New Page'))
      .take(10),
  }));
  expect(stored.late.map((doc) => doc._id)).toEqual([late.docId]);
  expect(stored.hidden.map((doc) => doc._id)).toEqual([hidden.docId]);
  expect(stored.hidden[0].markdown).toContain('Secret body must stay private');
  expect(stored.new).toEqual([]);
  const otherProject = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Other project' });
  const other = await importDoc('other-project-title', { title: 'Beyond Scan Page', projectId: otherProject });
  expect((await call('doc_read', { title: 'Beyond Scan Page', project })).id).toBe(late.docId);
  expect((await call('doc_read', { title: 'Beyond Scan Page', project: otherProject })).id).toBe(other.docId);
  await t.run(async (ctx) => {
    await ctx.db.insert('docs', {
      workspaceId: ws,
      projectId: project,
      title: 'Beyond Scan Page',
      markdown: 'Duplicate title',
      createdBy: member('Rohit')._id,
      updatedBy: member('Rohit')._id,
      updatedAt: Date.now(),
      archived: false,
    });
  });
  await expect(call('doc_read', { title: 'Beyond Scan Page', project })).rejects.toThrow(
    'use a document ID from docs_page',
  );
  expect((await call('doc_read', { id: late.docId })).id).toBe(late.docId);
  const explicit = await call('doc_write', {
    create: true,
    title: 'Entirely New Page',
    project,
    markdown: 'New page in a large library',
  });
  expect(explicit).toMatchObject({ created: true, revision: 1 });
  expect(explicit.id).not.toBe(late.docId);
  expect((await call('doc_read', { id: explicit.id })).markdown).toContain('New page in a large library');
  const sameTitle = await call('doc_write', {
    create: true,
    title: 'Beyond Scan Page',
    project,
    markdown: 'Intentional separate page',
  });
  const hiddenTitle = await call('doc_write', {
    create: true,
    title: 'Hidden Beyond Scan',
    project,
    markdown: 'New public page with the same title',
  });
  expect(sameTitle).toMatchObject({ created: true, revision: 1 });
  expect(hiddenTitle).toMatchObject({ created: true, revision: 1 });
  expect(new Set([explicit.id, sameTitle.id, hiddenTitle.id, late.docId, hidden.docId]).size).toBe(5);
  const originals = await t.run(async (ctx) => ({
    late: await ctx.db.get('docs', late.docId),
    hidden: await ctx.db.get('docs', hidden.docId),
  }));
  expect(originals.late).toMatchObject({ markdown: reread.markdown, revision: updated.revision });
  expect(originals.hidden).toMatchObject({ markdown: stored.hidden[0].markdown, revision: hidden.revision });
  for (const forbidden of [{ id: late.docId }, { expectedRevision: 1 }, { baseVersion: 1 }]) {
    await expect(
      call('doc_write', {
        create: true,
        title: 'Must not create with an update selector',
        project,
        markdown: 'Rejected',
        ...forbidden,
      }),
    ).rejects.toThrow('Explicit creation requires a title without');
  }
  await expect(
    call('doc_write', {
      create: 'true',
      title: 'Malformed create flag',
      project,
      markdown: 'Rejected',
    }),
  ).rejects.toThrow('create must be a boolean');
  await expect(call('doc_write', { create: true, project, markdown: 'Missing title' })).rejects.toThrow(
    'A title is required',
  );
  await expect(
    call('doc_write', {
      create: true,
      title: 'Private destination',
      project,
      folder,
      markdown: 'Rejected by destination access',
    }),
  ).rejects.toThrow(/folder/i);
});

test('explicit doc creation rechecks current create access in its final transaction', async () => {
  const { t, owner, ws, project } = await world();
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Final create access' });
  const tokenHash = await sha256(key),
    agent = 'create-reader';
  await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  const req = {
    tokenHash,
    agent,
    action: 'doc_write',
    args: { create: true, title: 'Revoked new page', project, markdown: 'Prepared before revocation' },
  };
  expect((await t.query(internal.knowledgeTransport.context, req)).doc).toBeNull();
  const prepared = await t.action(internal.docsNode.prepareDocument, { markdown: req.args.markdown });
  await t.run(async (ctx) => {
    const member = await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_name', (q: any) => q.eq('workspaceId', ws).eq('name', agent))
      .unique();
    const grant = await ctx.db
      .query('grants')
      .withIndex('by_memberId_and_projectId', (q: any) => q.eq('memberId', member!._id).eq('projectId', undefined))
      .unique();
    await ctx.db.patch('grants', grant!._id, { perms: { ...grant!.perms, docs: 'view' } });
  });
  await expect(
    t.mutation(internal.knowledgeTransport.createWrite, { ...req, content: prepared.content }),
  ).rejects.toThrow('You need edit access to docs here');
  expect(
    await t.run((ctx) =>
      ctx.db
        .query('docs')
        .withIndex('by_workspaceId_and_title', (q: any) => q.eq('workspaceId', ws).eq('title', req.args.title))
        .take(1),
    ),
  ).toEqual([]);
});

test('source reimports require a live baseline and repeated hashes cannot bless human edits', async () => {
  const { owner, importDoc } = await world();
  const first = await importDoc('source');
  await expect(importDoc('source', { sourceHash: 'v2', markdown: 'Source change' })).rejects.toThrow(
    /read its current revision/,
  );
  await expect(importDoc('source', { sourceHash: 'v2', expectedRevision: 0 })).rejects.toThrow('Document changed');
  const human = await owner.action(internal.docsNode.writeDocument, {
    docId: first.docId,
    markdown: 'Human addition',
    mode: 'append',
    expectedRevision: first.revision,
  });
  await expect(importDoc('source')).rejects.toThrow(/was edited/);
  expect((await owner.action(api.knowledge.exportPage, { docId: first.docId })).markdown).toContain('Human addition');
  await expect(
    importDoc('source', { sourceHash: 'v2', expectedRevision: first.revision, baseVersion: first.baseVersion }),
  ).rejects.toThrow('Document changed');
  const changed = await importDoc('source', {
    sourceHash: 'v2',
    markdown: 'Source change',
    expectedRevision: human.revision,
    baseVersion: human.baseVersion,
  });
  expect(changed.revision).toBe(human.revision + 1);
  const exported = await owner.action(api.knowledge.exportPage, { docId: first.docId });
  expect(exported.markdown).toContain('Source change');
  expect(exported.markdown).not.toContain('Human addition');
  expect(exported.doc.sourceRevision).toBe(changed.revision);
  const repeated = await importDoc('source', { sourceHash: 'v2', markdown: 'Source change' });
  expect(repeated.changed).toBe(false);
});

test('concurrent source imports deduplicate creation and only one replacement can consume a baseline', async () => {
  const { owner, importDoc } = await world();
  const creates = await Promise.all([importDoc('concurrent'), importDoc('concurrent')]);
  expect(new Set(creates.map((result) => result.docId)).size).toBe(1);
  expect(creates.map((result) => result.changed).sort()).toEqual([false, true]);
  const first = creates[0];
  const updates = await Promise.allSettled([
    importDoc('concurrent', {
      sourceHash: 'v2-a',
      markdown: 'First replacement',
      expectedRevision: first.revision,
      baseVersion: first.baseVersion,
    }),
    importDoc('concurrent', {
      sourceHash: 'v2-b',
      markdown: 'Second replacement',
      expectedRevision: first.revision,
      baseVersion: first.baseVersion,
    }),
  ]);
  expect(updates.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(updates.filter((result) => result.status === 'rejected')).toHaveLength(1);
  const live = await owner.action(api.knowledge.exportPage, { docId: first.docId });
  expect(live.revision).toBe(2);
  const history = await owner.query(api.knowledge.revisions, {
    docId: first.docId,
    paginationOpts: { numItems: 20, cursor: null },
  });
  expect(history.page.map((revision) => revision.revision)).toEqual([2, 1]);
});

test('search snippets quote a matching token instead of an earlier substring in an unrelated word', async () => {
  const { owner, ws, importDoc } = await world();
  const doc = await importDoc('evidence', {
    title: 'Driver guidance',
    markdown: 'driver '.repeat(100) + '\n\nRiver policy evidence',
  });
  const hits = await allSearch(owner, { workspaceId: ws, q: 'river', type: 'doc' });
  expect(hits.map((hit) => hit.id)).toEqual([doc.docId]);
  expect(hits[0].snippet).toContain('River policy evidence');
});

test('hidden source collisions fail without exposing document identity or content', async () => {
  const { priya, sam, folder, importDoc } = await world();
  const hidden = await importDoc('same-source', { folderId: folder, title: 'Sensitive identity' }, priya);
  try {
    await importDoc('same-source', { sourceHash: 'v2', expectedRevision: 1 }, sam);
    throw new Error('Should reject a hidden collision');
  } catch (error) {
    expect(String(error)).toContain('No such document');
    expect(String(error)).not.toContain(hidden.docId);
    expect(String(error)).not.toContain('Sensitive identity');
    expect((error as { data?: { docId?: string } }).data?.docId).toBeUndefined();
  }
});

test('a link-limit failure rolls back page creation, source metadata, PM and history', async () => {
  const { t, ws, importDoc } = await world();
  const markdown = Array.from({ length: 501 }, (_, i) => `[${i}](atlas://doc/target${i})`).join('\n');
  await expect(importDoc('too-many-links', { markdown })).rejects.toThrow('at most 500');
  const rows = await t.run((ctx) =>
    ctx.db
      .query('docs')
      .withIndex('by_workspaceId_and_sourceId', (q) => q.eq('workspaceId', ws).eq('sourceId', 'too-many-links'))
      .take(2),
  );
  expect(rows).toEqual([]);
});

test('link indexes follow accepted edits and backlinks expose only readable pages', async () => {
  const { owner, priya, sam, folder, importDoc } = await world();
  const target = await importDoc('target', { title: 'Target' });
  const linking = await importDoc('linking', { title: 'Linking', markdown: `[Target](atlas://doc/${target.docId})` });
  const privateLink = await importDoc(
    'private-link',
    { folderId: folder, title: 'Private linker', markdown: `[Target](/w/example/docs/${target.docId})` },
    priya,
  );
  const accessible = await sam.query(api.knowledge.details, { docId: target.docId });
  expect(accessible?.backlinks.map((doc) => doc._id)).toEqual([linking.docId]);
  expect(accessible?.backlinks.map((doc) => doc._id)).not.toContain(privateLink.docId);
  await owner.action(internal.docsNode.writeDocument, {
    docId: linking.docId,
    markdown: 'Removed link',
    expectedRevision: linking.revision,
  });
  expect((await sam.query(api.knowledge.details, { docId: target.docId }))?.backlinks).toEqual([]);
});

test('review transitions need a human editor, retain history, and accepted edits invalidate approval', async () => {
  const { t, owner, ws, importDoc } = await world();
  const doc = await importDoc('review');
  await expect(owner.mutation(api.knowledge.updateMetadata, { docId: doc.docId, status: 'approved' })).rejects.toThrow(
    'Invalid review transition',
  );
  await owner.mutation(api.knowledge.updateMetadata, {
    docId: doc.docId,
    status: 'in_review',
    tags: [' clean ', 'clean'],
  });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Test' });
  const tokenHash = await sha256(key);
  await t.mutation(internal.agentApi.call, { tokenHash, agent: 'test-agent', action: 'checkin', args: {} });
  await expect(
    t.run(async (ctx) => {
      const me = await ctx.db
        .query('members')
        .withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', ws).eq('name', 'test-agent'))
        .unique();
      return updateMetadataFor(ctx, me!, { docId: doc.docId, status: 'approved' });
    }),
  ).rejects.toThrow('A person must approve');
  await owner.mutation(api.knowledge.updateMetadata, {
    docId: doc.docId,
    status: 'approved',
    expectedRevision: (await owner.query(api.docs.get, { docId: doc.docId }))!.doc.revision,
  });
  const approved = await owner.query(api.knowledge.details, { docId: doc.docId });
  expect(approved?.doc.reviewedBy).toBeDefined();
  expect(approved?.doc.tags).toEqual(['clean']);
  await owner.action(internal.docsNode.writeDocument, {
    docId: doc.docId,
    markdown: 'Edited approved content',
    expectedRevision: approved!.doc.revision,
  });
  const draft = await owner.query(api.knowledge.details, { docId: doc.docId });
  expect(draft?.doc.status).toBe('draft');
  expect(draft?.doc.reviewedBy).toBeUndefined();
  expect(draft?.doc.reviewedAt).toBeUndefined();
  await expect(
    owner.mutation(api.knowledge.updateMetadata, {
      docId: doc.docId,
      status: 'in_review',
      expectedRevision: doc.revision,
    }),
  ).rejects.toThrow('Document changed');
  await owner.mutation(api.knowledge.updateMetadata, {
    docId: doc.docId,
    status: 'in_review',
    expectedRevision: draft!.doc.revision,
  });
  expect(
    (await owner.query(api.knowledge.revisions, { docId: doc.docId, paginationOpts: { numItems: 20, cursor: null } }))
      .page,
  ).toHaveLength(5);
});

test('successor metadata rejects cycles and a superseded page cannot lose its successor', async () => {
  const { owner, importDoc } = await world();
  const a = await importDoc('a'),
    b = await importDoc('b');
  await owner.mutation(api.knowledge.updateMetadata, { docId: a.docId, supersededBy: b.docId });
  await expect(owner.mutation(api.knowledge.updateMetadata, { docId: b.docId, supersededBy: a.docId })).rejects.toThrow(
    'cycle',
  );
  await owner.mutation(api.knowledge.updateMetadata, { docId: a.docId, status: 'in_review' });
  await owner.mutation(api.knowledge.updateMetadata, {
    docId: a.docId,
    status: 'approved',
    expectedRevision: (await owner.query(api.docs.get, { docId: a.docId }))!.doc.revision,
  });
  await owner.mutation(api.knowledge.updateMetadata, { docId: a.docId, status: 'superseded' });
  await expect(owner.mutation(api.knowledge.updateMetadata, { docId: a.docId, supersededBy: null })).rejects.toThrow(
    'Choose a successor',
  );
  await owner.mutation(api.knowledge.updateMetadata, { docId: a.docId, status: 'draft', supersededBy: null });
  expect((await owner.query(api.knowledge.details, { docId: a.docId }))?.successor).toBeNull();
});

test('hierarchy reads use the child index and move prevents cycles, depth overflow and audience changes', async () => {
  const { t, owner, priya, project, ws, folder, member, importDoc } = await world();
  const parent = await importDoc('parent', { folderId: folder }, priya);
  const child = await importDoc('child', { parentId: parent.docId }, priya);
  await t.run(async (ctx) => {
    for (let i = 0; i < 130; i++)
      await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: project,
        title: `Other ${i}`,
        markdown: '',
        archived: false,
        createdBy: member('Rohit')._id,
        updatedBy: member('Rohit')._id,
        updatedAt: Date.now(),
      });
  });
  expect((await priya.query(api.knowledge.details, { docId: parent.docId }))?.children.map((doc) => doc._id)).toEqual([
    child.docId,
  ]);
  await expect(priya.mutation(api.knowledge.move, { docId: parent.docId, parentId: child.docId })).rejects.toThrow(
    'inside itself',
  );
  await expect(priya.mutation(api.knowledge.move, { docId: child.docId, parentId: null })).rejects.toThrow(
    'different audiences',
  );
  await owner.mutation(api.knowledge.move, { docId: child.docId, parentId: null });
  expect((await owner.query(api.knowledge.details, { docId: child.docId }))?.parent).toBeNull();
  await owner.mutation(api.knowledge.move, { docId: child.docId, parentId: parent.docId });
  const deep = await t.run(async (ctx) => {
    let parentId: Id<'docs'> | undefined;
    for (let i = 0; i < 31; i++)
      parentId = await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: project,
        parentId,
        title: `Depth ${i}`,
        markdown: '',
        archived: false,
        createdBy: member('Rohit')._id,
        updatedBy: member('Rohit')._id,
        updatedAt: Date.now(),
      });
    return parentId!;
  });
  await expect(owner.mutation(api.knowledge.move, { docId: parent.docId, parentId: deep })).rejects.toThrow(
    'nesting limit',
  );
  expect((await owner.query(api.knowledge.details, { docId: parent.docId }))?.parent).toBeNull();
});

test('one search ranks approved documents first across documents, issues and chat, and fetch reads any hit', async () => {
  const { t, owner, ws, project, sam, folder, importDoc } = await world();
  const draft = await importDoc('draft-src', { title: 'Pricing notes', markdown: 'zeppelin pricing draft' });
  const approved = await importDoc('approved-src', { title: 'Zeppelin pricing', markdown: 'final zeppelin pricing' });
  await updateMetadataViaHuman(owner, approved.docId, 'in_review');
  await updateMetadataViaHuman(owner, approved.docId, 'approved');
  await owner.mutation(api.issues.create, { projectId: project, title: 'Fix zeppelin pricing page' });
  const hidden = await importDoc('hidden-src', { title: 'Zeppelin secret', markdown: 'zeppelin pricing secret', folderId: folder });
  const channelId = await t.run(async (ctx) => {
    const channel = await ctx.db
      .query('channels')
      .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws).eq('projectId', project))
      .first();
    return channel!._id;
  });
  // Older chat than any scan window still comes back through the full-text index.
  await t.run(async (ctx) => {
    const author = (await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws).eq('kind', 'human')).first())!;
    for (let i = 0; i < 300; i++)
      await ctx.db.insert('messages', { workspaceId: ws, channelId, authorId: author._id, body: `filler ${i}`, kind: 'note', mentions: [] });
  });
  const messageId = await owner.mutation(api.messages.send, { channelId, body: 'We agreed zeppelin pricing stays at five' });
  const result = await owner.query(api.knowledge.search, {
    workspaceId: ws, workspace: true,
    q: 'zeppelin pricing',
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect(result.isDone).toBe(true);
  const ids = result.page.map((hit: SearchHit) => hit.id);
  expect(ids[0]).toBe(approved.docId);
  expect(ids).toContain(draft.docId);
  expect(ids).toContain(messageId);
  expect(result.page.map((hit: SearchHit) => hit.type).sort()).toEqual(['doc', 'doc', 'doc', 'issue', 'message']);
  // Sam is not in the private folder: the hidden page is neither listed nor fetchable.
  const samIds = (
    await sam.query(api.knowledge.search, { workspaceId: ws, workspace: true, q: 'zeppelin', paginationOpts: { numItems: 10, cursor: null } })
  ).page.map((hit: SearchHit) => hit.id);
  expect(samIds).not.toContain(hidden.docId);
  expect(samIds).toContain(approved.docId);
  const paged = await owner.query(api.knowledge.search, {
    workspaceId: ws, workspace: true,
    q: 'zeppelin pricing',
    paginationOpts: { numItems: 2, cursor: null },
  });
  const rest = await owner.query(api.knowledge.search, {
    workspaceId: ws, workspace: true,
    q: 'zeppelin pricing',
    paginationOpts: { numItems: 10, cursor: paged.continueCursor },
  });
  expect([...paged.page, ...rest.page].map((hit: SearchHit) => hit.id)).toEqual(ids);
  const { fetchFor } = await import('./knowledge');
  const fetched = await t.run(async (ctx) => {
    const me = (await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws).eq('kind', 'human')).take(10)).find((m) => m.name === 'Sam')!;
    return {
      message: await fetchFor(ctx, me, { id: `message:${messageId}` }),
      hidden: await fetchFor(ctx, me, { id: `doc:${hidden.docId}` }).catch((e: Error) => e.message),
    };
  });
  expect(fetched.message.text).toContain('five');
  expect(fetched.hidden).toMatch(/not visible/);
});

async function updateMetadataViaHuman(owner: Awaited<ReturnType<typeof signIn>>, docId: Id<'docs'>, status: 'in_review' | 'approved') {
  const expectedRevision = (await owner.query(api.docs.get, { docId }))!.doc.revision;
  await owner.mutation(api.knowledge.updateMetadata, { docId, status, expectedRevision });
}

test('snippets quote the body rather than repeat a title heading', async () => {
  const { owner, ws, importDoc } = await world();
  await importDoc('heading-src', { title: 'Launch plan', markdown: '# Launch plan\n\nWe launch the kestrel pilot in March.' });
  const hit = (
    await owner.query(api.knowledge.search, { workspaceId: ws, workspace: true, q: 'launch', paginationOpts: { numItems: 5, cursor: null } })
  ).page[0];
  expect(hit.title).toBe('Launch plan');
  expect(hit.snippet).toContain('We launch the kestrel pilot');
  expect(hit.snippet).not.toMatch(/^Launch plan/);
});

test('library pages are filled with matching documents, not a fixed slice that filters thin out', async () => {
  const { t, owner, ws, project, member } = await world();
  const elsewhere = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Elsewhere' });
  const approved = await t.run(async (ctx) => {
    const me = member('Rohit')._id;
    const make = (projectId: Id<'projects'>, status: 'draft' | 'approved', i: number) =>
      ctx.db.insert('docs', {
        workspaceId: ws,
        projectId,
        title: `Library ${status} ${i}`,
        markdown: 'Library body',
        createdBy: me,
        updatedBy: me,
        updatedAt: Date.now(),
        archived: false,
        status,
      });
    const mine: Id<'docs'>[] = [];
    for (let i = 0; i < 7; i++) mine.push(await make(project, 'approved', i));
    // Newer than every approved page, and in another project: the old walk returned these as empty pages.
    for (let i = 0; i < 150; i++) await make(elsewhere, 'draft', i);
    return mine;
  });
  const walk = async (args: Record<string, unknown>) => {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 200; i++) {
      const result: { page: { _id: string }[]; isDone: boolean; continueCursor: string } = await owner.query(
        api.knowledge.page,
        { workspaceId: ws, ...args, paginationOpts: { numItems: 2, cursor } },
      );
      expect(result.page.length === 0 && !result.isDone).toBe(false);
      ids.push(...result.page.map((doc) => doc._id));
      if (result.isDone) return ids;
      cursor = result.continueCursor;
    }
    throw new Error('Library walk did not finish');
  };
  expect((await walk({ projectId: project, status: 'approved', archived: false })).sort()).toEqual([...approved].sort());
  const everything = await walk({ projectId: project, archived: false });
  expect(everything.sort()).toEqual([...approved].sort());
  const drafts = await walk({ projectId: elsewhere, status: 'draft', archived: false });
  expect(drafts).toHaveLength(150);
  expect(new Set(drafts).size).toBe(150);
});

test('search is scoped to the project unless the whole workspace is asked for; hits name their project and folder', async () => {
  const { owner, ws, project, folder, importDoc } = await world();
  const elsewhere = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Elsewhere' });
  const here = await importDoc('scope-here', { title: 'Zinc here', markdown: 'zinc note', folderId: folder });
  const there = await importDoc('scope-there', { title: 'Zinc there', markdown: 'zinc note', projectId: elsewhere });
  const scoped = await owner.query(api.knowledge.search, {
    workspaceId: ws,
    projectId: project,
    q: 'zinc',
    type: 'doc',
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect(scoped.page.map((hit: SearchHit) => hit.id)).toEqual([here.docId]);
  expect(scoped.page[0]).toMatchObject({ projectId: project, folderId: folder });
  const workspaceWide = await owner.query(api.knowledge.search, {
    workspaceId: ws,
    workspace: true,
    q: 'zinc',
    type: 'doc',
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect(workspaceWide.page.map((hit: SearchHit) => hit.id).sort()).toEqual([here.docId, there.docId].sort());
  await expect(
    owner.query(api.knowledge.search, { workspaceId: ws, q: 'zinc', paginationOpts: { numItems: 10, cursor: null } }),
  ).rejects.toThrow('Search a project');
  await expect(
    owner.query(api.knowledge.search, {
      workspaceId: ws,
      projectId: project,
      workspace: true,
      q: 'zinc',
      paginationOpts: { numItems: 10, cursor: null },
    }),
  ).rejects.toThrow('not both');
});

test('a details save from a form loaded before another save is refused, and changes nothing', async () => {
  const { owner, importDoc } = await world();
  const { docId } = await importDoc('details-version', { title: 'Details' });
  const first = await owner.mutation(api.knowledge.updateMetadata, { docId, expectedMetadataVersion: 0, tags: ['a'] });
  expect(first.metadataVersion).toBe(1);
  await expect(
    owner.mutation(api.knowledge.updateMetadata, { docId, expectedMetadataVersion: 0, tags: ['stale'], status: 'in_review' }),
  ).rejects.toThrow('These details changed');
  const doc = (await owner.query(api.docs.get, { docId }))!.doc;
  expect(doc.tags).toEqual(['a']);
  expect(doc.status).toBe('draft');
  expect(doc.metadataVersion).toBe(1);
});

test('a page cannot be filed under a database page, and a page left under a removed template does not break lists', async () => {
  const { t, owner, priya, ws, member } = await world();
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId: ws,
    name: 'Leads',
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  await owner.mutation(api.databaseTemplates.save, { databaseId, name: 'Inbound', values: { title: 'New lead' } });
  const [template] = await owner.query(api.databaseTemplates.list, { databaseId });
  await expect(owner.mutation(api.docs.create, { workspaceId: ws, parentId: template.pageId! })).rejects.toThrow(
    'cannot have child pages',
  );
  // A child left under the template page by older code, before creation refused it.
  const child = await t.run(async (ctx) => {
    const me = member('Rohit')._id;
    return ctx.db.insert('docs', {
      workspaceId: ws,
      parentId: template.pageId,
      title: 'Left behind',
      markdown: 'Ordinary child',
      createdBy: me,
      updatedBy: me,
      updatedAt: Date.now(),
      archived: false,
    });
  });
  await owner.mutation(api.databaseTemplates.remove, { databaseId, templateId: template._id });
  const pageArgs = { workspaceId: ws, paginationOpts: { numItems: 100, cursor: null } };
  const forMember = await priya.query(api.knowledge.page, pageArgs);
  expect(forMember.page.map((doc: { _id: string }) => doc._id)).not.toContain(child);
  expect(
    (await owner.query(api.knowledge.search, { workspaceId: ws, workspace: true, q: 'left', paginationOpts: { numItems: 10, cursor: null } })).isDone,
  ).toBe(true);
});

test('restricted matches cannot starve a readable older match out of search', async () => {
  const { t, ws, project, folder, member, sam } = await world();
  const readable = await t.run(async (ctx) => {
    const me = member('Rohit')._id;
    const make = (folderId: Id<'folders'> | undefined, title: string, updatedAt: number) =>
      ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: project,
        ...(folderId ? { folderId } : {}),
        title,
        markdown: 'Quartzline notes',
        createdBy: me,
        updatedBy: me,
        updatedAt,
        archived: false,
        status: 'draft',
      });
    const id = await make(undefined, 'Readable', 1);
    // Newer than the readable page and in a folder Sam cannot read: they fill the first candidate pool.
    for (let i = 0; i < 300; i++) await make(folder, `Restricted ${i}`, 2 + i);
    return id;
  });
  const hits = await allSearch(sam, { workspaceId: ws, projectId: project, q: 'quartzline' });
  // Only the readable page: none of the 300 restricted pages is shown to Sam.
  expect(hits.map((hit) => hit.id)).toEqual([readable]);
});

/** Counts what a search reads: the rows its candidate pools return, and each document loaded by id. */
function countingReads(ctx: any, tally: { rows: number; gets: string[] }) {
  const query = (builder: any): any =>
    new Proxy(builder, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const out = value.apply(target, args);
          if (prop === 'take') return out.then((rows: unknown[]) => ((tally.rows += rows.length), rows));
          return out && typeof out.then === 'function' ? out : query(out);
        };
      },
    });
  const db = new Proxy(ctx.db, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop === 'get')
        return (table: string, id: string) => {
          tally.gets.push(table);
          return value.call(target, table, id);
        };
      if (prop === 'query') return (...args: unknown[]) => query(value.apply(target, args));
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(ctx, { get: (target, prop) => (prop === 'db' ? db : Reflect.get(target, prop, target)) });
}

test('search loads full documents only for its page, and stops at the candidate pools (DOC-11)', async () => {
  const { t, ws, project } = await world();
  // 300 matching pages, each about 20 KB: a page of five should not load them all in full.
  const body = 'quartzline '.repeat(2000);
  await t.run(async (ctx) => {
    const me = await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', ws).eq('name', 'Rohit')).unique();
    for (let i = 0; i < 300; i++)
      await ctx.db.insert('docs', {
        workspaceId: ws,
        projectId: project,
        title: `Large ${i}`,
        markdown: `${body}${i}`,
        createdBy: me!._id,
        updatedBy: me!._id,
        updatedAt: 1_000 + i,
        archived: false,
        status: 'draft',
      });
  });
  const read = await t.run(async (ctx) => {
    const me = await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', ws).eq('name', 'Rohit')).unique();
    const tally = { rows: 0, gets: [] as string[] };
    const page = await searchFor(countingReads(ctx, tally), me!, {
      workspaceId: ws,
      workspace: true,
      q: 'quartzline',
      type: 'doc',
      paginationOpts: { numItems: 5, cursor: null },
    } as never);
    return { page, tally };
  });
  expect(read.page.page).toHaveLength(5);
  expect(read.page.isDone).toBe(false);
  // Full documents are read for the five hits on the page, and for nothing else.
  expect(read.tally.gets.filter((table) => table === 'docs')).toHaveLength(5);
  // The pools hold at most the markdown matches (256) and the newest documents (200), read once, with no wide pass
  // because the page is already full.
  expect(read.tally.rows).toBeLessThanOrEqual(256 + 200);
}, 60_000);

test('an identical reimport replaces an edited page once it carries the current revision and baseline', async () => {
  const { owner, importDoc } = await world();
  const first = await importDoc('same-file');
  const human = await owner.action(internal.docsNode.writeDocument, {
    docId: first.docId,
    markdown: 'Human addition',
    mode: 'append',
    expectedRevision: first.revision,
  });
  await expect(importDoc('same-file')).rejects.toThrow(/was edited/);
  const replaced = await importDoc('same-file', {
    expectedRevision: human.revision,
    baseVersion: human.baseVersion,
  });
  expect(replaced.changed).toBe(true);
  expect(replaced.revision).toBeGreaterThan(human.revision);
  const exported = await owner.action(api.knowledge.exportPage, { docId: first.docId });
  expect(exported.markdown).toContain('Initial content');
  expect(exported.markdown).not.toContain('Human addition');
  const again = await importDoc('same-file');
  expect(again.changed).toBe(false);
});

test('formatting inside a word does not split it: its runs read as one word, and blocks stay apart', () => {
  const text = richText([
    { id: 'a', type: 'paragraph', content: [{ type: 'text', text: 'download', styles: {} }] },
    { id: 'b', type: 'paragraph', content: [{ type: 'text', text: 'down', styles: { bold: true } }, { type: 'text', text: 'load', styles: {} }] },
    { id: 'c', type: 'table', content: { type: 'tableContent', rows: [{ cells: [[{ type: 'text', text: 'Up', styles: {} }], [{ type: 'text', text: 'load', styles: {} }]] }] } },
  ]);
  expect(text.split('\n')).toEqual(['download', 'download', 'Up', 'load']);
});

test('person reads and a knowledge export keep document content while hiding an inaccessible successor', async () => {
  const { t, owner, sam, ws, project, folder, importDoc } = await world();
  const { docId } = await importDoc('visible-predecessor', { markdown: 'A visible plan' });
  const { docId: successor } = await importDoc('private-successor', { folderId: folder });
  await owner.mutation(api.knowledge.updateMetadata, { docId, supersededBy: successor });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'Export test' });
  const tokenHash = await sha256(key);
  const agent = 'successor-reader';
  await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find(({ member }) => member.name === agent)!.member._id;
  const exportDocs = async () => (await t.action(internal.knowledgeTransport.call, { tokenHash, agent, action: 'knowledge_export', args: { project, limit: 10 } })) as { documents: { id: string; markdown: string; supersededBy?: string }[] };
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [agentId] });
  expect((await exportDocs()).documents.find((doc) => doc.id === docId)?.supersededBy).toBe(successor);
  await owner.mutation(api.folders.setAccess, { folderId: folder, members: [] });
  const exported = await exportDocs();
  const page = await sam.query(api.knowledge.page, { workspaceId: ws, projectId: project, paginationOpts: { numItems: 10, cursor: null } });
  const get = await sam.query(api.docs.get, { docId });
  const details = await sam.query(api.knowledge.details, { docId });
  expect((await owner.query(api.docs.get, { docId }))!.doc.supersededBy).toBe(successor);
  expect(get!.doc.blocks).toBeDefined();
  expect(details!.successor).toBeNull();
  const archive = exported.documents.find((d: { id: string }) => d.id === docId);
  expect(archive?.markdown).toContain('A visible plan');
  for (const doc of [get!.doc, details!.doc, page.page.find((d: { _id: string }) => d._id === docId), archive]) {
    expect.soft(doc).toBeDefined();
    expect.soft(doc).not.toHaveProperty('supersededBy');
  }
});

test('marking an approved document superseded treats a hidden saved successor as absent', async () => {
  const { t, owner, sam, folder, importDoc } = await world();
  const { docId } = await importDoc('approved-predecessor');
  const { docId: successor } = await importDoc('inaccessible-successor', { folderId: folder });
  await t.run((ctx) => ctx.db.patch('docs', docId, { status: 'approved', supersededBy: successor }));
  await expect(sam.mutation(api.knowledge.updateMetadata, { docId, status: 'superseded' })).rejects.toThrow('Choose a successor document');
  expect((await owner.query(api.docs.get, { docId }))!.doc.supersededBy).toBe(successor);
});

test('search snippets keep opening words and drop only a complete title heading', async () => {
  const { owner, ws, project, importDoc } = await world();
  await importDoc('heading', { title: 'Riverwatch', markdown: '## Riverwatch\n\nRiverwatch covers rainshadow data.' });
  await importDoc('sentence', { title: 'Plan', markdown: 'Plan for the rainshadow survey.' });
  await importDoc('prefix', { title: 'River', markdown: '## Riverbanks\n\nThe rainshadow habitat.' });
  await importDoc('title', { title: 'Rainshadow graph', markdown: 'Check the axes.' });
  await owner.mutation(api.issues.create, { projectId: project, title: 'Budget', description: 'Budget covers rainshadow costs.' });
  const channelId = await owner.mutation(api.channels.create, { workspaceId: ws, name: 'launch' });
  await owner.mutation(api.messages.send, { channelId, body: 'Launch follows the rainshadow study.' });
  const hits = await allSearch(owner, { workspaceId: ws, q: 'rainshadow' });
  expect(hits.map((hit) => hit.snippet).sort()).toEqual([
    'Budget covers rainshadow costs.',
    'Check the axes.',
    'Launch follows the rainshadow study.',
    'Plan for the rainshadow survey.',
    'Riverbanks The rainshadow habitat.',
    'Riverwatch covers rainshadow data.',
  ]);
});

test('the import limit counts the final Markdown newline', async () => {
  const { importDoc } = await world();
  const text = 'a'.repeat(900_000);
  await expect(importDoc('limit', { markdown: text.slice(1) + '\n' })).resolves.toMatchObject({ changed: true });
  await expect(importDoc('over', { markdown: text + '\n' })).rejects.toThrow('900,000');
});

test('search quotes the matching tag only when the body has no match', async () => {
  const { ws, owner, importDoc } = await world();
  const tags = ['other', 'marshonly'];
  await importDoc('populated', { title: 'Fieldwork', markdown: 'No dates yet.', tags });
  await importDoc('empty', { title: 'Notebook', markdown: '', tags });
  await importDoc('both', { title: 'Survey', markdown: 'Marshonly data.', tags });
  const hits = await allSearch(owner, { workspaceId: ws, q: 'marshonly', type: 'doc' });
  expect(hits.map((hit) => hit.snippet).sort()).toEqual(['Marshonly data.', 'marshonly', 'marshonly']);
});

test('search drops a matching raw heading ending in a lone carriage return', async () => {
  const { ws, owner, t, member } = await world();
  const author = member('Rohit')._id;
  await t.run((ctx) => ctx.db.insert('docs', {
    workspaceId: ws, title: 'Freshplan', markdown: '# Freshplan\r', createdBy: author, updatedBy: author, updatedAt: 1, archived: false,
  }));
  const hits = await allSearch(owner, { workspaceId: ws, q: 'Freshplan', type: 'doc' });
  expect(hits.map((hit) => hit.snippet)).toEqual(['']);
});

test('board search separates the name from the first card', async () => {
  const { owner, sam, ws, project } = await world();
  const board = await owner.mutation(api.boards.create, {
    workspaceId: ws, projectId: project, name: 'Marshboard',
    board: JSON.stringify({
      name: 'Marshboard', cards: [{ id: 'card', components: [{ type: 'text', text: 'Marshcard' }] }],
    }),
  });
  const matches = await allSearch(sam, { workspaceId: ws, q: 'Marshcard', type: 'board' });
  expect(matches).toMatchObject([{ id: board, snippet: 'Marshcard' }]);
});
