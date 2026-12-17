import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import * as docsNode from './docsNode';
import { blocksNode, documentBlocks } from './lib/document';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { pathOf, recordUpload, runAction, runQuery } from '../server/engine/runtime';
import postgres from 'postgres';
import { handleAttachment, publicOrigin, serveFile } from '../server/files';
import { exportArchive, restoreArchive, uploadAttachment } from '../public/agent/atlas-knowledge.mjs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
type Reply = { status: number; result?: any; error?: { code: string; message: string } };

async function world() {
  const t = setup({ currentRunner: true });
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Knowledge' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Private' });
  const { key, id: keyId } = await owner.mutation(api.keys.create, { workspaceId, label: 'Transport device' });
  const agent = 'transport@rog',
    tokenHash = await sha256(key);
  const http = async (bearer: string, name: string | undefined, action: string, args: unknown = {}): Promise<Reply> => {
    const response = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: name, action, args }),
    });
    return { status: response.status, ...((await response.json()) as object) };
  };
  const call = (action: string, args: unknown = {}) => http(key, agent, action, args);
  const create = async (title: string, extra: Record<string, unknown> = {}) => {
    const created = await call('doc_write', { title, project: 'Knowledge', markdown: 'Initial content', ...extra });
    expect(created.status).toBe(200);
    return created.result;
  };
  const read = (docId: Id<'docs'>) => owner.action(internal.docsNode.readDocument, { docId });
  return {
    t,
    owner,
    workspaceId,
    projectId,
    folderId,
    key,
    keyId,
    agent,
    tokenHash,
    caller: { tokenHash, agent },
    http,
    call,
    create,
    read,
  };
}

test('public rich create/read/append/replace/restore preserve blocks and enforce current versions', async () => {
  const { call, create } = await world();
  const blocks = [
    {
      id: 'toggle',
      type: 'toggleListItem',
      content: text('Details'),
      children: [{ id: 'child', type: 'paragraph', content: text('Nested') }],
    },
    {
      id: 'table',
      type: 'table',
      content: { type: 'tableContent', headerRows: 1, rows: [{ cells: [text('Header'), text('Value')] }] },
    },
    {
      id: 'recording',
      type: 'audio',
      props: { url: 'https://example.com/audio', name: 'Recording', caption: 'Caption' },
    },
  ];
  const created = await create('Rich page', { markdown: undefined, blocks });
  expect(created).toMatchObject({ created: true, id: created.documentId, revision: 1, baseVersion: 1 });
  const read = await call('doc_read', { id: created.id, format: 'blocks' });
  expect(read.result.blocks).toEqual(documentBlocks(blocksNode(blocks)));
  expect(await call('doc_write', { id: created.id, markdown: 'No guard' })).toMatchObject({
    status: 400,
    error: { code: 'bad_request', message: expect.stringMatching(/Replacement requires/) },
  });
  expect(await call('doc_restore', { id: created.id, revision: created.revision })).toMatchObject({
    status: 400,
    error: { code: 'bad_request' },
  });
  const appended = await call('doc_write', { id: created.id, mode: 'append', markdown: 'Appended live content' });
  expect(appended.result).not.toHaveProperty('markdown');
  expect((await call('doc_read', { id: created.id })).result.markdown).toContain('Appended live content');
  expect(
    await call('doc_write', { id: created.id, markdown: 'Stale revision', expectedRevision: created.revision }),
  ).toMatchObject({ status: 409, error: { code: 'conflict' } });
  expect(
    await call('doc_write', { id: created.id, markdown: 'Stale PM version', baseVersion: created.baseVersion }),
  ).toMatchObject({ status: 409, error: { code: 'conflict' } });
  const restored = await call('doc_restore', {
    id: created.id,
    revision: created.revision,
    expectedRevision: appended.result.revision,
    baseVersion: appended.result.baseVersion,
  });
  expect(restored.status).toBe(200);
  expect((await call('doc_read', { id: created.id, format: 'blocks' })).result.blocks).toEqual(read.result.blocks);
  const replaced = await call('doc_write', {
    id: created.id,
    markdown: 'Guarded replacement',
    expectedRevision: restored.result.revision,
  });
  expect((await call('doc_read', { id: created.id })).result).toMatchObject({
    markdown: 'Guarded replacement\n',
    revision: replaced.result.revision,
    baseVersion: replaced.result.baseVersion,
  });
});

test('source import is idempotent and refuses to replace a manually edited source without a current guard', async () => {
  const { call, read, owner } = await world();
  const args = {
    sourceId: 'wiki:entry',
    sourceHash: 'hash-v1',
    title: 'Imported page',
    project: 'Knowledge',
    blocks: [{ id: 'source', type: 'paragraph', content: text('First source') }],
  };
  const imported = await call('knowledge_import', args);
  expect(imported.status).toBe(200);
  expect(imported.result.changed).toBe(true);
  const repeated = await call('knowledge_import', args);
  expect(repeated.result).toMatchObject({
    id: imported.result.id,
    changed: false,
    revision: imported.result.revision,
    baseVersion: imported.result.baseVersion,
  });
  const manual = await owner.action(internal.docsNode.writeDocument, {
    docId: imported.result.id,
    markdown: 'A person changed the source',
    expectedRevision: imported.result.revision,
  });
  expect(await call('knowledge_import', args)).toMatchObject({ status: 409, error: { code: 'conflict' } });
  const changedSource = {
    ...args,
    sourceHash: 'hash-v2',
    blocks: [{ id: 'source', type: 'paragraph', content: text('Second source') }],
  };
  expect(await call('knowledge_import', changedSource)).toMatchObject({ status: 409, error: { code: 'conflict' } });
  const accepted = await call('knowledge_import', {
    ...changedSource,
    expectedRevision: manual.revision,
    baseVersion: manual.baseVersion,
  });
  expect(accepted.result).toMatchObject({ id: imported.result.id, changed: true });
  expect((await read(imported.result.id)).markdown).toBe('Second source\n');
});

test('first rich read initializes a valid device member once; repeated reads do not touch the key', async () => {
  const { t, owner, workspaceId, keyId, call } = await world();
  const id = await owner.mutation(api.docs.create, { workspaceId, title: 'Pre-existing page' });
  await t.finishAllScheduledFunctions(() => {});
  expect((await call('doc_read', { id })).status).toBe(200);
  await t.run((ctx) => ctx.db.patch('apiKeys', keyId, { lastUsedAt: undefined }));
  const notices = t.notices.length;
  expect((await call('doc_read', { id })).status).toBe(200);
  expect((await t.run((ctx) => ctx.db.get('apiKeys', keyId)))!.lastUsedAt).toBeUndefined();
  expect(
    t.notices.slice(notices).some((notice) => notice.tables.includes('apiKeys') || notice.tables.includes('members')),
  ).toBe(false);
});

test('current run seals limit rich read/write/export and reading does not mark the run acted', async () => {
  const { t, owner, workspaceId, projectId, folderId, keyId, key, agent, tokenHash, http, call, create } =
    await world();
  const publicPage = await create('Public page');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId });
  const agentId = members.find((m) => m.member.name === agent)!.member._id;
  const samId = members.find((m) => m.member.name === 'Sam')!.member._id;
  await owner.mutation(api.folders.setAccess, { folderId, members: [agentId] });
  const privateId = await owner.mutation(api.docs.create, { workspaceId, projectId, folderId, title: 'Private page' });
  await t.finishAllScheduledFunctions(() => {});
  expect((await call('doc_read', { id: privateId })).status).toBe(200);
  await owner.mutation(api.runLimits.update, { keyId, settings: { allowed: [samId], dailyLimit: 20, overrides: [] } });
  const runId = await sam.action(api.runs.start, { agentId, prompt: 'Read the public page' });
  const claimed = (await t.mutation(internal.agentApi.call, {
    tokenHash,
    agent,
    action: 'run_claim',
    args: { id: runId, device: 'rog', hold: true, levels: true },
  })) as { token: string };
  await t.run((ctx) => ctx.db.patch('runs', runId, { actedAt: undefined }));
  expect((await http(claimed.token, undefined, 'doc_read', { id: publicPage.id })).status).toBe(200);
  expect((await t.run((ctx) => ctx.db.get('runs', runId)))!.actedAt).toBeUndefined();
  expect(await http(claimed.token, undefined, 'doc_read', { id: privateId })).toMatchObject({
    status: 404,
    error: { code: 'not_found' },
  });
  expect(
    await http(claimed.token, undefined, 'doc_write', { id: privateId, markdown: 'Denied', expectedRevision: 1 }),
  ).toMatchObject({ status: 404, error: { code: 'not_found' } });
  expect(await http(claimed.token, 'some-other-agent', 'doc_read', { id: publicPage.id })).toMatchObject({
    status: 403,
    error: { code: 'forbidden' },
  });
  // The physical device key stays narrowed while Sam's process is held on it.
  expect(await http(key, agent, 'doc_read', { id: privateId })).toMatchObject({
    status: 404,
    error: { code: 'not_found' },
  });
  const exported: string[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 10; pages++) {
    const page = await http(claimed.token, undefined, 'knowledge_export', cursor ? { cursor } : {});
    expect(page.status).toBe(200);
    exported.push(...page.result.documents.map((doc: { _id: string }) => doc._id));
    cursor = page.result.nextCursor;
    if (!cursor) break;
  }
  expect(exported).toContain(publicPage.id);
  expect(exported).not.toContain(privateId);
  expect((await t.run((ctx) => ctx.db.get('runs', runId)))!.actedAt).toBeUndefined();
  const recoveredSource = {
    _id: 'runRecoveryCopy',
    title: 'Run restored page',
    markdown: 'Public recovery',
    archived: true,
  };
  const recovery = await http(claimed.token, undefined, 'knowledge_restore', {
    workspaceId,
    document: recoveredSource,
    mode: 'copy',
    phase: 'content',
  });
  expect(recovery.status).toBe(200);
  const finalized = await http(claimed.token, undefined, 'knowledge_restore', {
    workspaceId,
    document: recoveredSource,
    mode: 'copy',
    phase: 'links',
    idMap: { runRecoveryCopy: recovery.result.documentId },
    expectedRevision: recovery.result.revision,
    baseVersion: recovery.result.baseVersion,
  });
  expect(finalized.status).toBe(200);
  expect((await owner.action(internal.docsNode.readDocument, { docId: recovery.result.documentId })).doc.archived).toBe(
    true,
  );
  expect((await t.run((ctx) => ctx.db.get('runs', runId)))!.actedAt).toBeDefined();
});

test('public rich calls reject another supplied workspace, invalid metadata, and missing edit permission', async () => {
  const { t, owner, workspaceId, call, create, read, agent } = await world();
  const page = await create('Scoped page');
  const foreign = await owner.mutation(api.workspaces.create, { name: 'Other workspace' });
  for (const action of [
    'doc_read',
    'doc_write',
    'doc_restore',
    'knowledge_import',
    'knowledge_export',
    'knowledge_restore',
  ]) {
    // Each with only fields it takes: one it does not take is refused before anything else (KOB-9).
    const takes = ['doc_read', 'doc_write', 'doc_restore', 'knowledge_restore'].includes(action) ? { id: page.id } : {};
    const writes = ['doc_write', 'knowledge_import', 'knowledge_restore'].includes(action) ? { markdown: 'Denied' } : {};
    const revision = ['doc_write', 'doc_restore', 'knowledge_restore'].includes(action) ? { expectedRevision: page.revision } : {};
    expect(await call(action, { workspaceId: foreign, ...takes, ...writes, ...revision })).toMatchObject({
      status: 404,
      error: { code: 'not_found' },
    });
  }
  expect(await call('doc_write', { id: page.id, markdown: 'Denied', expectedRevision: -1 })).toMatchObject({
    status: 400,
    error: { code: 'bad_request' },
  });
  expect(await call('doc_write', { title: 'Invalid', markdown: 'Both formats', blocks: [] })).toMatchObject({
    status: 400,
    error: { code: 'bad_request' },
  });
  expect(
    await call('doc_write', { title: 'Invalid', blocks: [{ type: 'paragraph', props: { dropped: true } }] }),
  ).toMatchObject({ status: 400, error: { code: 'bad_request' } });
  const memberId = (await owner.query(api.members.list, { workspaceId })).find((m) => m.member.name === agent)!.member
    ._id;
  await owner.mutation(api.members.setAccess, {
    memberId,
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'view' },
  });
  expect((await call('doc_read', { id: page.id })).status).toBe(200);
  expect(await call('doc_write', { id: page.id, markdown: 'Denied', expectedRevision: page.revision })).toMatchObject({
    status: 403,
    error: { code: 'forbidden' },
  });
  expect((await read(page.id)).revision).toBe(page.revision);
  void t;
});

test('revoking the device during preparation blocks the public final write without creating a revision', async () => {
  const { owner, keyId, call, create, read } = await world();
  const page = await create('Revocation page');
  const before = await read(page.id);
  const prepare = docsNode.prepareDocument as unknown as { _handler: (...args: unknown[]) => Promise<unknown> };
  const original = prepare._handler;
  vi.spyOn(prepare, '_handler').mockImplementation(async (...args) => {
    const prepared = await original(...args);
    await owner.mutation(api.keys.revoke, { keyId });
    return prepared;
  });
  expect(
    await call('doc_write', { id: page.id, markdown: 'Revoked pending edit', expectedRevision: before.revision }),
  ).toMatchObject({ status: 401, error: { code: 'unauthorized' } });
  expect(await read(page.id)).toMatchObject({
    revision: before.revision,
    blocks: before.blocks,
    baseVersion: before.baseVersion,
  });
});

test('cloud rich calls enforce current OAuth scope, member access, caller exclusivity and final grant revocation', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const { t, owner, workspaceId, caller, create, read } = await world();
  const page = await create('Cloud page');
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const sam = await signIn(t, 'Sam');
  await sam.mutation(api.rooms.enter, { code: display });
  const me = (await sam.query(api.workspaces.get, { workspaceId }))!.me;
  const grants = await t.run(async (ctx) => {
    const base = {
      clientId: 'test-client',
      userId: me.userId!,
      memberId: me._id,
      workspaceId,
      resource: 'https://atlas.test/api/mcp',
      createdAt: Date.now(),
    };
    const readGrant = await ctx.db.insert('mcpGrants', { ...base, scope: 'read' });
    const writeGrant = await ctx.db.insert('mcpGrants', { ...base, scope: 'write' });
    for (const [grantId, tokenHash] of [
      [readGrant, 'read-token'],
      [writeGrant, 'write-token'],
    ] as const)
      await ctx.db.insert('mcpTokens', {
        grantId,
        tokenHash,
        kind: 'access',
        expiresAt: Date.now() + 60_000,
        family: tokenHash,
      });
    return { writeGrant };
  });
  const remote = (action: string, args: unknown, mcpTokenHash = 'write-token') =>
    t.action(internal.knowledgeTransport.call, { mcpTokenHash, action, args });
  expect(await remote('doc_read', { id: page.id }, 'read-token')).toMatchObject({ id: page.id });
  await expect(
    remote('doc_write', { id: page.id, markdown: 'Denied', expectedRevision: page.revision }, 'read-token'),
  ).rejects.toThrow(/connection does not allow/);
  await expect(
    t.action(internal.knowledgeTransport.call, {
      ...caller,
      mcpTokenHash: 'write-token',
      action: 'doc_read',
      args: { id: page.id },
    }),
  ).rejects.toThrow(/unavailable to cloud/);
  await expect(remote('knowledge_restore', { document: {}, mode: 'copy', phase: 'content' })).rejects.toThrow(
    /unavailable to cloud/,
  );
  await owner.mutation(api.members.setAccess, {
    memberId: me._id,
    perms: { chat: 'edit', issues: 'edit', docs: 'view', boards: 'edit', agents: 'view' },
  });
  await expect(
    remote('doc_write', { id: page.id, markdown: 'Denied by current membership', expectedRevision: page.revision }),
  ).rejects.toThrow(/edit access/);
  await owner.mutation(api.members.setAccess, {
    memberId: me._id,
    perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
  });
  const prepare = docsNode.prepareDocument as unknown as { _handler: (...args: unknown[]) => Promise<unknown> };
  const original = prepare._handler;
  vi.spyOn(prepare, '_handler').mockImplementation(async (...args) => {
    const prepared = await original(...args);
    await t.run((ctx) => ctx.db.patch('mcpGrants', grants.writeGrant, { revokedAt: Date.now() }));
    return prepared;
  });
  await expect(
    remote('doc_write', { id: page.id, markdown: 'Revoked pending cloud edit', expectedRevision: page.revision }),
  ).rejects.toThrow(/OAuth grant/);
  expect((await read(page.id)).revision).toBe(page.revision);
});

test('paginated public exports include active and archived live PM pages and honor folder scope', async () => {
  const { t, owner, projectId, folderId, call, create, read } = await world();
  const active = await create('Active page', { folder: 'Private' });
  const archived = await create('Archived page', { folder: 'Private' });
  const elsewhere = await create('Elsewhere');
  await owner.mutation(api.docs.update, { docId: archived.id, archived: true });
  const live = await read(active.id);
  await t.run((ctx) =>
    ctx.db.patch('docs', active.id, {
      markdown: 'Deliberately stale cache',
      blocks: [{ id: 'stale-cache', type: 'paragraph', content: text('Stale') }],
    }),
  );
  const collect = async (args: Record<string, unknown>) => {
    const docs: any[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 20; pages++) {
      const page = await call('knowledge_export', { ...args, ...(cursor ? { cursor } : {}) });
      expect(page.status).toBe(200);
      expect(page.result.documents.length).toBeLessThanOrEqual(1);
      docs.push(...page.result.documents);
      cursor = page.result.nextCursor;
      expect(page.result.isDone).toBe(cursor === null);
      if (!cursor) return docs;
    }
    throw new Error('Export pagination did not terminate');
  };
  const all = await collect({});
  expect(new Set(all.map((doc) => doc._id))).toEqual(new Set([active.id, archived.id, elsewhere.id]));
  expect(all.find((doc) => doc._id === active.id)).toMatchObject({
    markdown: live.markdown,
    blocks: live.blocks,
    revision: live.revision,
    baseVersion: live.baseVersion,
  });
  expect(all.find((doc) => doc._id === archived.id).archived).toBe(true);
  const scoped = await collect({ project: projectId, folder: folderId });
  expect(new Set(scoped.map((doc) => doc._id))).toEqual(new Set([active.id, archived.id]));
});

test('an export page holds the number of documents asked for, one by default, and every document comes once', async () => {
  const { owner, call, create } = await world();
  const made = [];
  for (const title of ['One', 'Two', 'Three', 'Four', 'Five']) made.push(await create(title));
  // Two of them archived: they come after the active ones, in pages of their own.
  for (const doc of made.slice(3)) await owner.mutation(api.docs.update, { docId: doc.id, archived: true });
  const collect = async (args: Record<string, unknown>) => {
    const pages: string[][] = [];
    let cursor: string | null = null;
    do {
      const page: Reply = await call('knowledge_export', { ...args, ...(cursor ? { cursor } : {}) });
      expect(page.status, JSON.stringify(page.error)).toBe(200);
      pages.push(page.result.documents.map((doc: { _id: string }) => doc._id));
      cursor = page.result.nextCursor;
      expect(page.result.isDone).toBe(cursor === null);
      expect(pages.length).toBeLessThan(20);
    } while (cursor);
    return pages;
  };
  const everyone = new Set(made.map((doc) => doc.id));
  const one = await collect({});
  expect(Math.max(...one.map((page) => page.length))).toBe(1);
  expect(new Set(one.flat())).toEqual(everyone);
  const two = await collect({ limit: 2 });
  expect(Math.max(...two.map((page) => page.length))).toBe(2);
  expect(two.flat()).toHaveLength(5);
  expect(new Set(two.flat())).toEqual(everyone);
  expect(two.length).toBeLessThan(one.length);
  const wide = await collect({ limit: 10 });
  expect(wide.flat()).toHaveLength(5);
  expect(new Set(wide.flat())).toEqual(everyone);
  for (const limit of [0, 1.5, -1, '2', true]) {
    const refused = await call('knowledge_export', { limit });
    expect([String(limit), refused.status]).toEqual([String(limit), 400]);
    expect(refused.error).toMatchObject({ code: 'bad_request', message: 'limit must be a whole number, 1 or more' });
  }
  // Installed device kits ask for 50: above the maximum is served at the maximum, not refused.
  for (let n = 0; n < 9; n++) await create(`More ${n}`);
  const many = await call('knowledge_export', { limit: 50 });
  expect(many.status, JSON.stringify(many.error)).toBe(200);
  expect(many.result.documents).toHaveLength(10);
  expect(many.result.isDone).toBe(false);
});

test('exports include owned attachment metadata and canonicalize only recognized live media/link destinations', async () => {
  const { t, owner, workspaceId, keyId, caller, create, read } = await world();
  const page = await create('Attachment page');
  const storageId = await t.withEngine(() => recordUpload({
    path: 'transport-attachment',
    store: 'postgres',
    key: 'transport-attachment',
    workspaceId,
    owner: 'unused-owner',
    size: 3,
    contentType: 'image/png',
    sha256: 'abc',
  }));
  const ownerId = (await owner.query(api.workspaces.get, { workspaceId }))!.me._id;
  await t.run((ctx) =>
    ctx.db.insert('docMedia', {
      docId: page.id,
      workspaceId,
      storageId: storageId as Id<'_storage'>,
      createdBy: ownerId,
      name: 'image.png',
      size: 3,
      contentType: 'image/png',
    }),
  );
  const oldUrl = `http://localhost:5173/api/storage/transport-attachment?storageId=${storageId}&token=expired-token`;
  const localUrl = `/api/storage/transport-attachment?storageId=${storageId}`;
  const placeholderHost = `//archive.invalid${localUrl}`;
  const backslashHost = `/\t\\archive.invalid${localUrl}`;
  const blocks = [
    { id: 'image', type: 'image', props: { url: oldUrl, caption: `Literal ${oldUrl}` } },
    {
      id: 'download',
      type: 'paragraph',
      content: [{ type: 'link', href: oldUrl, content: text('Download') }, ...text(`Literal ${oldUrl}`)],
    },
    { id: 'external', type: 'video', props: { url: 'https://example.com/video', caption: 'External media' } },
    // Another site's address that starts with a slash is not this page's file.
    { id: 'elsewhere', type: 'video', props: { url: `//foreign.invalid/api/storage/transport-attachment?storageId=${storageId}` } },
    { id: 'placeholder-host', type: 'video', props: { url: placeholderHost } },
    { id: 'backslash-host', type: 'video', props: { url: backslashHost } },
    { id: 'local', type: 'video', props: { url: localUrl } },
  ];
  await owner.action(internal.docsNode.writeDocument, { docId: page.id, blocks, expectedRevision: page.revision });
  await owner.mutation(api.docs.update, { docId: page.id, archived: true });
  const live = await read(page.id);
  await t.withEngine(async (root) => {
    root.credential = caller;
    const docs: any[] = [];
    let cursor: string | null = null;
    for (let pages = 0; pages < 6; pages++) {
      const response = await runAction(root, pathOf(internal.knowledgeTransport.call), {
        ...caller,
        action: 'knowledge_export',
        args: cursor ? { cursor } : {},
      });
      docs.push(...response.documents);
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      _id: page.id,
      archived: true,
      revision: live.revision,
      baseVersion: live.baseVersion,
      attachments: [
        { storageId, name: 'image.png', contentType: 'image/png', size: 3, url: `atlas://file/${storageId}` },
      ],
    });
    expect(docs[0].blocks).toMatchObject([
      { id: 'image', props: { url: `atlas://file/${storageId}`, caption: `Literal ${oldUrl}` } },
      { id: 'download', content: [{ href: `atlas://file/${storageId}` }, { text: `Literal ${oldUrl}` }] },
      { id: 'external', props: { url: 'https://example.com/video' } },
      { id: 'elsewhere', props: { url: `//foreign.invalid/api/storage/transport-attachment?storageId=${storageId}` } },
      { id: 'placeholder-host', props: { url: placeholderHost } },
      { id: 'backslash-host', props: { url: backslashHost } },
      { id: 'local', props: { url: `atlas://file/${storageId}` } },
    ]);
    expect(docs[0].markdown).toContain(`atlas://file/${storageId}`);
  });
  expect((await t.run((ctx) => ctx.db.get('apiKeys', keyId)))!.revoked).toBe(false);
});

test('archive round trip preserves foreign destinations and remaps local documents and attachments', async () => {
  const { t, owner, call, create, read, key, agent, caller, workspaceId, projectId } = await world();
  const page = await create('Foreign destinations');
  const other = await create('Linked document');
  const project = await owner.mutation(api.projects.create, { workspaceId, name: 'Restored' });
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 1 });
  const origin = new URL(publicOrigin());
  const url = origin.origin;
  const secret = 'test-secret';
  const bytes = Buffer.from('archive attachment');
  const media = { name: 'attachment.txt', contentType: 'text/plain' };
  const upload = (body: Buffer, file: typeof media, target: { docId: string }) =>
    uploadAttachment({ url, key, agent }, body, file, target, async (input, init) =>
      t.withEngine(async () => (await handleAttachment(new Request(input, init), {
        sql, schema: t.schema, secret, authenticate: async () => ({ identity: null, credential: caller }),
      }))!),
    );
  const download = async (value: string) => {
    const request = new Request(value);
    const path = decodeURIComponent(new URL(value).pathname.slice('/api/storage/'.length));
    const response = await t.withEngine(() => serveFile(sql, t.schema, path, request, secret));
    expect(response.status, response.ok ? undefined : await response.text()).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  };
  const rich = async (action: string, args: unknown) => {
    if (action === 'file_read') {
      // The HTTP fixture bypasses server/handler.ts, which sets the credential on the request root.
      return t.withEngine(async root => {
        root.credential = caller;
        return (await runQuery(root, pathOf(internal.agentApi.read), { ...caller, action, args })).result;
      });
    }
    const reply = await call(action, args);
    expect(reply.status, reply.error?.message).toBe(200);
    return reply.result;
  };
  try {
    const stored = await upload(bytes, media, { docId: page.id });
    const path = new URL(stored.url).pathname;
    const query = `?storageId=${stored.storageId}`;
    const local = path + query;
    const doc = `/w/${workspaceId}/p/${projectId}/docs/${other.id}#section`;
    const foreignOrigins = [
      '//archive.invalid', '/\\archive.invalid', '/\t\\archive.invalid', '///archive.invalid', 'https://other.invalid',
      `${origin.protocol === 'http:' ? 'https:' : 'http:'}//${origin.host}`, `${origin.protocol}//${origin.hostname}:9`,
    ];
    const foreign = foreignOrigins.flatMap((host) => [
      host + local,
      host + local.replace('/api/storage/', '/%61PI/StOrAgE/'),
      host + doc.replace('/docs/', '/%64OCS/'),
      `${host}/atlas://doc/${other.id}`,
    ]);
    foreign.push('//other.invalid/api/storage/someone-elses-file', 'https://other.invalid/api/storage/foreign-blob?storageId=foreign-file');
    const sourceUrl = foreign[2];
    const destinations = [
      local, local.replace('/api/storage/', '/%61PI/StOrAgE/'), doc.replace('/docs/', '/%64OCS/'), `atlas://doc/${other.id}`, ...foreign,
    ];
    const mediaTypes = ['image', 'video', 'audio', 'file'];
    const blocks = [
      { id: 'links', type: 'paragraph', content: destinations.flatMap((href, i) => [
        { type: 'link', href, content: text(`Link ${i}`) }, ...text(' '),
      ]) },
      ...destinations.flatMap((value, i) => mediaTypes.map((type) => ({
        id: `${type}-${i}`, type, props: { url: value },
      }))),
    ];
    await owner.action(internal.docsNode.writeDocument, { docId: page.id, blocks, expectedRevision: page.revision });
    await owner.mutation(api.knowledge.updateMetadata, { docId: page.id, sourceUrl });
    const archive = await exportArchive(rich, { project: projectId, includeFiles: true, download });
    expect(archive.files).toMatchObject([{ storageId: stored.storageId, data: bytes.toString('base64') }]);
    const linksOf = (blocks: unknown[]) =>
      (blocks[0] as { content: { href?: string }[] }).content.flatMap(({ href }) => href === undefined ? [] : [href]);
    const archived = archive.records.find((record: { document: { _id: string } }) => record.document._id === page.id)!.document;
    expect(linksOf(archived.blocks)).toEqual([`atlas://file/${stored.storageId}`, ...destinations.slice(1)]);
    let preview: Awaited<ReturnType<typeof read>> | undefined;
    const restoring = await restoreArchive(archive, async (action: string, args: any) => {
      const result = await rich(action, args);
      if (args.phase === 'content' && args.document._id === page.id) preview = await read(result.documentId);
      return result;
    }, { project, upload });
    const restoredId = restoring.idMap[page.id];
    const [{ storageId: newFile }] = await owner.query(api.filesAccess.list, { docId: restoredId });
    const newDoc = restoring.idMap[other.id];
    const restored = await read(restoredId);
    const stable = `atlas://file/${newFile}`;
    const expected = [stable, stable, `/w/${workspaceId}/p/${project}/docs/${newDoc}#section`, `atlas://doc/${newDoc}`, ...foreign];
    expect(restored.doc.projectId).toBe(project);
    expect(restored.doc.sourceUrl).toBe(sourceUrl);
    expect(newFile).not.toBe(stored.storageId);
    expect(linksOf(restored.blocks)).toEqual(expected);
    expect(linksOf(preview!.blocks).slice(4)).toEqual(foreign);
    expect(preview!.doc.sourceUrl).toBe(sourceUrl);
    expect(restored.blocks.slice(1).map((block: any) => block.props.url)).toEqual(expected.flatMap(value => mediaTypes.map(() => value)));
    const file = await rich('file_read', { docId: restoredId, storageId: newFile });
    expect(await download(file.url)).toEqual(bytes);

    // An old attachment inventory may give the same spelling as a foreign URL in the page.
    const document = { ...archived, attachments: [{ ...archived.attachments[0], url: foreign[0] }] };
    const contentOnly = await rich('knowledge_restore', { document, mode: 'copy', phase: 'content', project });
    expect(linksOf((await read(contentOnly.documentId)).blocks).slice(4)).toEqual(foreign);
    await rich('knowledge_restore', {
      document, mode: 'copy', phase: 'links', project,
      idMap: restoring.idMap,
      storageMap: { [stored.storageId]: { storageId: newFile, url: file.url } },
      expectedRevision: restored.revision, baseVersion: restored.baseVersion,
    });
    expect(linksOf((await read(restoredId)).blocks)).toEqual(expected);
  } finally {
    await sql.end();
  }
});

test('a heading that repeats the page title is not written twice, and a page keeps its chosen font', async () => {
  const { call, owner } = await world();
  const { withoutTitleHeading } = await import('./knowledgeTransport');
  expect(withoutTitleHeading('# Launch plan\n\nBody', 'Launch plan')).toBe('Body');
  expect(withoutTitleHeading('# Launch notes\n\nBody', 'Launch plan')).toBe('# Launch notes\n\nBody');
  const created = await call('doc_write', {
    create: true,
    title: 'Launch plan',
    project: 'Knowledge',
    markdown: '# Launch plan\n\nWe ship in March.\n\n# Risks\n\nNone yet.',
  });
  const page = (await call('doc_read', { id: created.result.id })).result;
  expect(page.markdown).toBe('We ship in March.\n\n# Risks\n\nNone yet.\n');
  await call('doc_write', { id: page.id, mode: 'append', markdown: '# Launch plan\n\nAppended section' });
  expect((await call('doc_read', { id: page.id })).result.markdown).toContain('# Launch plan\n\nAppended section');
  await owner.mutation(api.docs.update, { docId: page.id, font: 'serif' });
  const stored = await owner.query(api.docs.get, { docId: page.id });
  expect(stored?.doc).toMatchObject({ font: 'serif', revision: page.revision + 1 });
  await owner.mutation(api.docs.update, { docId: page.id, font: 'default' });
  expect((await owner.query(api.docs.get, { docId: page.id }))?.doc.font).toBeUndefined();
});

test('an agent can write code inside bold, and a block that cannot be stored is named in the refusal', async () => {
  const { call, create } = await world();
  const page = await create('Reopen rules', { markdown: '**needs `reopen: true`** to claim' });
  expect((await call('doc_read', { id: page.id })).result.markdown).toContain('reopen: true');
  expect(
    await call('doc_write', {
      title: 'Broken page',
      project: 'Knowledge',
      blocks: [
        { type: 'paragraph', content: text('Intro') },
        { type: 'paragraph', content: [{ type: 'text', text: 'needs `reopen`', styles: { bold: true, code: true } }] },
      ],
    }),
  ).toMatchObject({
    status: 400,
    error: { code: 'bad_request', message: 'Invalid document block content in block 2 (paragraph): "needs `reopen`"' },
  });
});

test('doc_write counts the final newline in the Markdown limit', async () => {
  const { call, create } = await world();
  const markdown = 'a'.repeat(900_000);
  expect(await create('At the limit', { markdown })).toMatchObject({ created: true });
  const over = await call('doc_write', { title: 'Over', project: 'Knowledge', markdown: markdown + '\n' });
  expect(over.status).toBe(400);
  expect(over.error?.message).toBe('Invalid markdown');
});
