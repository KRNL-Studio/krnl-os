import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
const previousOrigins = process.env.WHAT_CHANGED_ORIGINS,
  previousKey = process.env.WHAT_CHANGED_ENCRYPTION_KEY;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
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

test('completed issue capture reads saved private source and rejects unfinished, foreign and hidden issues', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://os.krnl.studio');
  process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com';
  process.env.WHAT_CHANGED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
  const t = setup(),
    owner = await signIn(t, 'CaptureOwner'),
    editor = await signIn(t, 'CaptureEditor');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Capture' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Launch' });
  const other = await owner.mutation(api.projects.create, { workspaceId, name: 'Other' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  await editor.mutation(api.rooms.enter, { code: display });
  const sent: Record<string, any>[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string));
    return Response.json({ ok: true, data: { products: [{ id: 'launch-product' }], id: 'captured-entry' } });
  });
  await owner.action(api.whatChanged.link, {
    projectId,
    origin: 'https://changes.example.com',
    productId: 'launch-product',
    token: 'capture-secret',
  });
  const issue = await owner.mutation(api.issues.create, {
    projectId,
    title: 'Restore the saved filter',
    description: 'Private diagnostic notes',
    status: 'done',
  });
  const captured = await editor.action(api.whatChanged.captureIssue, { projectId, issueId: issue.id });
  expect(captured.ok).toBe(true);
  expect(sent.at(-1)).toMatchObject({
    command: 'entry.create',
    maxRole: 'editor',
    args: {
      title: 'Restore the saved filter',
      body: 'Private diagnostic notes',
      productId: 'launch-product',
      sources: [
        {
          type: 'krnl',
          id: `issue:${issue.id}`,
          label: issue.key,
          url: `https://os.krnl.studio/w/${workspaceId}/p/${projectId}/issues/${issue.id}`,
        },
      ],
    },
  });
  const unfinished = await owner.mutation(api.issues.create, {
    projectId,
    title: 'Still being reviewed',
    status: 'in_review',
  });
  await expect(owner.action(api.whatChanged.captureIssue, { projectId, issueId: unfinished.id })).rejects.toThrow(
    'Complete the issue',
  );
  const foreign = await owner.mutation(api.issues.create, { projectId: other, title: 'Other product', status: 'done' });
  await expect(owner.action(api.whatChanged.captureIssue, { projectId, issueId: foreign.id })).rejects.toThrow(
    'No such issue',
  );
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Owner only' });
  const members = await owner.query(api.members.list, { workspaceId });
  const ownerId = members.find((m) => m.member.name === 'CaptureOwner')!.member._id;
  await owner.mutation(api.folders.setAccess, { folderId, members: [ownerId] });
  const hidden = await owner.mutation(api.issues.create, {
    projectId,
    title: 'Hidden source',
    status: 'done',
    folderId,
  });
  await expect(editor.action(api.whatChanged.captureIssue, { projectId, issueId: hidden.id })).rejects.toThrow(
    'No such issue',
  );
  const forged = { type: 'krnl', id: `issue:${hidden.id}`, label: 'Hidden' };
  await expect(
    editor.action(api.whatChanged.command, {
      projectId,
      command: 'entry.create',
      args: { title: 'Hidden source', sources: [forged] },
    }),
  ).rejects.toThrow('Capture completed issues');
  await expect(
    editor.action(api.whatChanged.command, {
      projectId,
      command: 'import.apply',
      args: { reviewed: true, entries: [{ title: 'Hidden source', sources: [forged] }] },
    }),
  ).rejects.toThrow('Capture completed issues');
  expect(sent).toHaveLength(2);
  await editor.action(api.whatChanged.command, {
    projectId,
    command: 'entry.create',
    args: { title: 'Typed by hand', sources: [{ type: 'manual', id: 'note:1' }] },
  });
  expect(sent).toHaveLength(3);
});
