import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { blocksNode, documentBlocks, documentMarkdown, withoutDerivedLinkProps } from './lib/document';
import { markdownToBlocks } from './lib/blocknote';

test('a page never stores a linked database name or URL, even when an export is written back', async () => {
  const t = setup();
  const owner = await signIn(t, 'Linked Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Linked stored' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Private pipeline' });
  const source = (await owner.query(api.databases.get, { databaseId })).views[0];
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Board' });
  await t.finishAllScheduledFunctions(() => {});
  const linked = { id: 'linked', type: 'databaseView', props: { databaseId, viewId: source._id, config: '{}' } };
  const first = await owner.action(internal.docsNode.readDocument, { docId });
  await owner.action(internal.docsNode.writeDocument, { docId, blocks: [linked], expectedRevision: first.revision });
  const exported = await owner.action(api.knowledge.exportPage, { docId });
  expect(exported.blocks[0]).toMatchObject({ props: { databaseName: 'Private pipeline' } });
  const again = await owner.action(internal.docsNode.readDocument, { docId });
  await owner.action(internal.docsNode.writeDocument, { docId, blocks: exported.blocks, expectedRevision: again.revision });
  const stored = (await owner.query(api.docs.get, { docId }))!.doc;
  expect(JSON.stringify(stored.blocks)).not.toContain('Private pipeline');
  expect(JSON.stringify(stored.blocks)).not.toContain('/databases/');
  expect(stored.markdown).not.toContain('Private pipeline');
  expect(stored.blocks).toMatchObject([{ props: { databaseId, databaseName: '' } }]);
});

test('linked blocks survive rich/Markdown agent writes and exports without changing source settings', async () => {
  const t = setup();
  const owner = await signIn(t, 'Linked');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Linked' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Pipeline' });
  await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Acme' }, { title: 'Bee' }] });
  const source = (await owner.query(api.databases.get, { databaseId })).views[0];
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Dashboard' });
  await t.finishAllScheduledFunctions(() => {});
  const config = { filters: { propertyId: 'title', op: 'equals', value: 'Acme' }, visibleProperties: ['title'] };
  const blocks = [
    { id: 'linked', type: 'databaseView', props: { databaseId, viewId: source._id, config: JSON.stringify(config) } },
  ];
  const first = await owner.action(internal.docsNode.readDocument, { docId });
  await owner.action(internal.docsNode.writeDocument, { docId, blocks, expectedRevision: first.revision });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Linked test' });
  const tokenHash = await sha256(key);
  const agent = 'linked-agent';
  await t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  const http = async (action: string, args: unknown) => {
    const response = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action, args }),
    });
    expect(response.status).toBe(200);
    return (await response.json()).result;
  };
  const current = await http('doc_read', { id: docId });
  const exact = await http('doc_read', { id: docId, format: 'blocks' });
  expect(exact.blocks[0]).toMatchObject({ type: 'databaseView', props: { databaseId, viewId: source._id } });
  expect(current.markdown).toContain('Pipeline · Table');
  expect(current.markdown).toContain(`/databases/${databaseId}`);
  const node = blocksNode(markdownToBlocks(current.markdown));
  // The name and URL are read per reader, so only the link itself is stored.
  expect(documentBlocks(node)[0]).toMatchObject({
    props: { databaseId, viewId: source._id, databaseName: '', viewName: '', url: '' },
  });
  expect(documentMarkdown(node)).toContain(databaseId);
  await http('doc_write', {
    id: docId,
    markdown: current.markdown,
    expectedRevision: current.revision,
  });
  const exported = await owner.action(api.knowledge.exportPage, { docId });
  expect(exported.blocks[0]).toMatchObject({
    type: 'databaseView',
    props: { databaseId, viewId: source._id, config: JSON.stringify(config) },
  });
  expect(documentBlocks(node)).toEqual(withoutDerivedLinkProps(exported.blocks));
  const linked = await owner.query(api.databaseLinked.open, { docId, databaseId, viewId: source._id, config });
  expect(linked.status).toBe('ready');
  expect(linked.initial!.rows.map((r: any) => r.values.title)).toEqual(['Acme']);
  expect((await owner.query(api.databases.get, { databaseId })).views[0].config).toEqual({});
});

test('linked reads and picker enforce source ACL and doc access, including revoked folders', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const viewer = await signIn(t, 'Viewer');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Linked' });
  await t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', 'test|Viewer'))
      .unique();
    const memberId = await ctx.db.insert('members', {
      workspaceId,
      userId: user!._id,
      name: 'Viewer',
      kind: 'human',
      role: 'member',
    });
    await ctx.db.insert('grants', {
      workspaceId,
      memberId,
      perms: { docs: 'view', chat: 'none', issues: 'none', boards: 'none', agents: 'none' },
    });
  });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Project' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Secret' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    projectId,
    folderId,
    name: 'Secret pipeline',
  });
  await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Secret lead' }] });
  const viewId = (await owner.query(api.databases.get, { databaseId })).views[0]._id;
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Shared doc' });
  await t.finishAllScheduledFunctions(() => {});
  const first = await owner.action(internal.docsNode.readDocument, { docId });
  await owner.action(internal.docsNode.writeDocument, {
    docId,
    expectedRevision: first.revision,
    blocks: [{ type: 'databaseView', props: { databaseId, viewId, config: '{}' } }],
  });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  expect(await viewer.query(api.databaseLinked.open, { docId, databaseId, viewId, config: {} })).toEqual({
    status: 'no_access',
  });
  expect(await viewer.query(api.databaseLinked.picker, { workspaceId })).toEqual([]);
  const read = await viewer.action(internal.docsNode.readDocument, { docId });
  expect(read.markdown).toContain('No access');
  expect(read.markdown).not.toContain('Secret pipeline');
  expect(read.markdown).not.toContain('Secret lead');
  const outside = await signIn(t, 'Outside');
  await expect(outside.query(api.databaseLinked.open, { docId, databaseId, viewId, config: {} })).rejects.toThrow();
});

test('an unconfigured database block is an accepted placeholder, while a half-configured reference is refused', async () => {
  const t = setup();
  const owner = await signIn(t, 'Placeholder');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Placeholder' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Pipeline' });
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Notes' });
  await t.finishAllScheduledFunctions(() => {});
  const first = await owner.action(internal.docsNode.readDocument, { docId });
  const empty = { id: 'empty', type: 'databaseView', props: { databaseId: '', viewId: '', config: '{}' } };
  // The slash menu inserts this placeholder; text typed after it must still save (DOC-7).
  await owner.action(internal.docsNode.writeDocument, {
    docId,
    expectedRevision: first.revision,
    blocks: [empty, ...markdownToBlocks('Still saving')],
  });
  const saved = await owner.action(internal.docsNode.readDocument, { docId });
  expect(saved.markdown).toContain('Still saving');
  await expect(
    owner.action(internal.docsNode.writeDocument, {
      docId,
      expectedRevision: saved.revision,
      blocks: [{ id: 'partial', type: 'databaseView', props: { databaseId, viewId: '', config: '{}' } }],
    }),
  ).rejects.toThrow('No such view');
});

test('linked view settings that are not JSON text are refused', async () => {
  const t = setup();
  const owner = await signIn(t, 'Settings');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Settings' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Pipeline' });
  const viewId = (await owner.query(api.databases.get, { databaseId })).views[0]._id;
  const docId = await owner.mutation(api.docs.create, { workspaceId, title: 'Notes' });
  await t.finishAllScheduledFunctions(() => {});
  const first = await owner.action(internal.docsNode.readDocument, { docId });
  const write = (config: unknown) =>
    owner.action(internal.docsNode.writeDocument, {
      docId,
      expectedRevision: first.revision,
      blocks: [{ id: 'linked', type: 'databaseView', props: { databaseId, viewId, config } }],
    });
  await expect(write('{not json')).rejects.toThrow('Invalid linked view settings');
  for (const config of [{ visibleProperties: ['title'] }, 5]) await expect(write(config)).rejects.toThrow('bad_request');
});
