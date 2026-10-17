import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
const previousOrigins = process.env.WHAT_CHANGED_ORIGINS,
  previousKey = process.env.WHAT_CHANGED_ENCRYPTION_KEY;
afterEach(() => {
  vi.unstubAllGlobals();
  if (previousOrigins === undefined) delete process.env.WHAT_CHANGED_ORIGINS;
  else process.env.WHAT_CHANGED_ORIGINS = previousOrigins;
  if (previousKey === undefined) delete process.env.WHAT_CHANGED_ENCRYPTION_KEY;
  else process.env.WHAT_CHANGED_ENCRYPTION_KEY = previousKey;
});
test('native integration encrypts links, narrows live rights and refuses removed members and administration', async () => {
  process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com';
  process.env.WHAT_CHANGED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
  const t = setup(),
    owner = await signIn(t, 'Owner'),
    editor = await signIn(t, 'Editor'),
    viewer = await signIn(t, 'Viewer');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Releases' }),
    projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Tool' });
  const editorMember = await t.run(async (ctx) => {
    let editorId;
    for (const [name, level] of [
      ['Editor', 'edit'],
      ['Viewer', 'view'],
    ] as const) {
      const user = await ctx.db
        .query('users')
        .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', `test|${name}`))
        .unique();
      const memberId = await ctx.db.insert('members', {
        workspaceId,
        userId: user!._id,
        name,
        kind: 'human',
        role: 'member',
      });
      if (name === 'Editor') editorId = memberId;
      await ctx.db.insert('grants', {
        workspaceId,
        memberId,
        projectId,
        perms: { chat: 'none', issues: level, docs: level, boards: 'none', agents: 'none' },
      });
    }
    if (!editorId) throw new Error('Editor fixture missing');
    return editorId;
  });
  const sent: Array<{ command: string; maxRole: string; args: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer scoped-secret');
    if (typeof init.body !== 'string') throw new Error('Expected JSON request body');
    const body = JSON.parse(init.body);
    sent.push(body);
    return Response.json({ ok: true, data: { products: [{ id: 'tool-product' }] } });
  });
  await owner.action(api.whatChanged.link, {
    projectId,
    origin: 'https://changes.example.com',
    productId: 'tool-product',
    token: 'scoped-secret',
  });
  const stored = await t.run((ctx) => ctx.db.get('projects', projectId));
  expect(stored!.whatChanged!.credential).not.toContain('scoped-secret');
  const publicStatus = await viewer.query(api.whatChanged.status, { projectId });
  expect(publicStatus).toMatchObject({ linked: true, role: 'viewer', canManage: false });
  expect(JSON.stringify(publicStatus)).not.toContain('credential');
  await editor.action(api.whatChanged.command, { projectId, command: 'entry.create', args: { title: 'Captured' } });
  expect(sent.at(-1)).toMatchObject({ maxRole: 'editor', args: { productId: 'tool-product' } });
  await expect(
    editor.action(api.whatChanged.command, { projectId, command: 'release.publish', args: { id: 'release' } }),
  ).rejects.toThrow('not available');
  await expect(
    viewer.action(api.whatChanged.command, { projectId, command: 'entry.create', args: { title: 'No' } }),
  ).rejects.toThrow('not available');
  await viewer.action(api.whatChanged.command, { projectId, command: 'workspace.get', args: {} });
  expect(sent.at(-1)!.maxRole).toBe('viewer');
  await owner.action(api.whatChanged.command, { projectId, command: 'release.publish', args: { id: 'release' } });
  expect(sent.at(-1)!.maxRole).toBe('publisher');
  await expect(owner.action(api.whatChanged.command, { projectId, command: 'token.create', args: {} })).rejects.toThrow(
    'not available',
  );
  await expect(editor.action(api.whatChanged.unlink, { projectId })).rejects.toThrow('owner or admin');
  await t.run((ctx) => ctx.db.patch('members', editorMember, { removed: true }));
  await expect(
    editor.action(api.whatChanged.command, { projectId, command: 'workspace.get', args: {} }),
  ).rejects.toThrow('not in this workspace');
  await owner.action(api.whatChanged.unlink, { projectId });
  expect((await owner.query(api.whatChanged.status, { projectId })).linked).toBe(false);
});
