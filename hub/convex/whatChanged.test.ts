import { ConvexError } from 'convex/values';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import { linksOf } from './whatChanged';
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
  expect(linksOf(stored!)[0].credential).not.toContain('scoped-secret');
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
  const capture = { projectId, issueId: issue.id, operationId: 'issue-capture-receipt-123' };
  const captured = await editor.action(api.whatChanged.captureIssue, capture);
  const sentBeforeReplay = sent.length;
  expect(await editor.action(api.whatChanged.captureIssue, capture)).toEqual(captured);
  expect(sent).toHaveLength(sentBeforeReplay);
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

/** Run a link that should fail and return what the server said: the code and message the client shows. */
async function linkFailure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => {
      throw new Error('Expected the link to fail');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return (error as ConvexError<{ code: string; message: string }>).data;
}

test('a failed link says which of the four things is wrong and saves nothing', async () => {
  process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com';
  process.env.WHAT_CHANGED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
  const t = setup(),
    owner = await signIn(t, 'LinkOwner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Link errors' }),
    projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Tool' });
  const answer = vi.fn<(init: RequestInit) => Promise<Response>>();
  vi.stubGlobal('fetch', (_url: unknown, init: RequestInit) => answer(init));
  const attempt = (overrides: Partial<{ origin: string; productId: string }> = {}) =>
    linkFailure(
      owner.action(api.whatChanged.link, {
        projectId,
        origin: 'https://changes.example.com',
        productId: 'tool-product',
        token: 'scoped-secret',
        ...overrides,
      }),
    );

  // 1. The origin is not approved: nothing is sent to it.
  for (const origin of [
    'https://elsewhere.example.com',
    'http://changes.example.com',
    'https://changes.example.com/api',
    'https://user:pass@changes.example.com',
    'changes.example.com',
  ]) {
    const said = await attempt({ origin });
    expect(said.code).toBe('origin_not_approved');
    expect(said.message).toContain('Use an approved what changed? HTTPS origin');
  }
  expect(answer).not.toHaveBeenCalled();

  // 2. what changed? does not know the token (or it was revoked).
  answer.mockResolvedValueOnce(
    Response.json({ ok: false, error: { code: 'unauthorized', message: 'Invalid API token' } }, { status: 401 }),
  );
  const rejected = await attempt();
  expect(rejected.code).toBe('token_rejected');
  expect(rejected.message).toContain('did not accept this token');

  // 3. The token is for another product, or reaches more than this one.
  answer.mockResolvedValueOnce(
    Response.json({ ok: false, error: { code: 'forbidden', message: 'Product mismatch' } }, { status: 403 }),
  );
  const other = await attempt();
  expect(other.code).toBe('token_scope');
  expect(other.message).toContain('different product');
  answer.mockResolvedValueOnce(Response.json({ ok: true, data: { products: [{ id: 'someone-else' }] } }));
  expect(await attempt()).toEqual(other);
  answer.mockResolvedValueOnce(Response.json({ ok: true, data: { products: [] } }));
  expect(await attempt()).toEqual(other);
  answer.mockResolvedValueOnce(
    Response.json({ ok: true, data: { products: [{ id: 'tool-product' }, { id: 'second-product' }] } }),
  );
  const more = await attempt();
  expect(more.code).toBe('token_scope');
  expect(more.message).toContain('more than this one product');

  // 4. The service cannot be reached, is too slow, or is not what changed?.
  answer.mockRejectedValueOnce(new TypeError('fetch failed'));
  const unreachable = await attempt();
  expect(unreachable.code).toBe('service_unreachable');
  expect(unreachable.message).toContain('Could not reach what changed?');
  answer.mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'));
  const slow = await attempt();
  expect(slow.code).toBe('service_unreachable');
  expect(slow.message).toContain('did not answer in time');
  answer.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }));
  const wrongService = await attempt();
  expect(wrongService.code).toBe('service_unreachable');
  expect(wrongService.message).toContain('not like what changed? does');
  expect(new Set([unreachable.message, slow.message, wrongService.message]).size).toBe(3);

  // Any other refusal passes on what the service said.
  answer.mockResolvedValueOnce(
    Response.json({ ok: false, error: { code: 'internal', message: 'Request could not be completed' } }, { status: 500 }),
  );
  const refused = await attempt();
  expect(refused.code).toBe('service_error');
  expect(refused.message).toContain('Request could not be completed');

  // None of it leaked the token or saved a link.
  for (const said of [rejected, other, more, unreachable, slow, wrongService, refused])
    expect(JSON.stringify(said)).not.toContain('scoped-secret');
  expect((await owner.query(api.whatChanged.status, { projectId })).linked).toBe(false);
  expect((await t.run((ctx) => ctx.db.get('projects', projectId)))!.whatChanged).toBeUndefined();

  // The same credential links once the service accepts it.
  answer.mockResolvedValueOnce(Response.json({ ok: true, data: { products: [{ id: 'tool-product' }] } }));
  await owner.action(api.whatChanged.link, {
    projectId,
    origin: 'https://changes.example.com',
    productId: 'tool-product',
    token: 'scoped-secret',
  });
  expect((await owner.query(api.whatChanged.status, { projectId })).linked).toBe(true);
});

test('a linked product that stops answering says so instead of a server error', async () => {
  process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com';
  process.env.WHAT_CHANGED_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
  const t = setup(),
    owner = await signIn(t, 'DownOwner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Down' }),
    projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Tool' });
  vi.stubGlobal('fetch', async () => Response.json({ ok: true, data: { products: [{ id: 'tool-product' }] } }));
  await owner.action(api.whatChanged.link, {
    projectId,
    origin: 'https://changes.example.com',
    productId: 'tool-product',
    token: 'scoped-secret',
  });
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('fetch failed');
  });
  const said = await linkFailure(
    owner.action(api.whatChanged.command, { projectId, command: 'workspace.get', args: {} }),
  );
  expect(said.code).toBe('service_unreachable');
});

test('manual command attempts stop on a lost reply and replay a recorded answer', async () => {
  vi.stubEnv('WHAT_CHANGED_ORIGINS', 'https://changes.example.com');
  vi.stubEnv('WHAT_CHANGED_ENCRYPTION_KEY', Buffer.alloc(32, 8).toString('base64'));
  const t = setup();
  const owner = await signIn(t, 'Manual release Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Manual release workspace' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Manual release project' });
  const productId = 'release-product';
  let attempts = 0;
  let reply = 'lost';
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const request = JSON.parse(init.body as string) as { command: string };
    if (request.command === 'workspace.get') {
      return Response.json({ ok: true, data: { products: [{ id: productId }] } });
    }
    attempts++;
    if (reply === 'lost') throw new TypeError('provider accepted the entry and closed the connection');
    if (reply === 'refused') return Response.json({ ok: false, error: { code: 'rate_limited', message: 'Try again' } });
    if (reply === 'server-error') return Response.json({ ok: false, error: { code: 'internal', message: 'Failed' } }, { status: 500 });
    return Response.json({ ok: true, data: { id: 'first-answer' } });
  });
  await owner.action(api.whatChanged.link, { projectId, productId, origin: 'https://changes.example.com', token: 'manual-fixture' });
  const call = { projectId, productId, command: 'entry.create', args: { title: 'Captured' }, operationId: 'manual-lost-reply-1234' };
  let firstError: unknown;
  try {
    await owner.action(api.whatChanged.command, call);
  } catch (error) {
    firstError = error;
  }
  reply = 'accepted';
  await owner.action(api.whatChanged.command, call).catch(() => {});
  expect(attempts).toBe(1);
  expect(firstError).toBeInstanceOf(ConvexError);
  expect((firstError as ConvexError<{ code: string }>).data.code).toBe('outcome_unknown');
  await expect(owner.action(api.whatChanged.command, { ...call, args: { title: 'Different' } })).rejects.toThrow('different change');

  const done = { ...call, operationId: 'manual-confirmed-1234' };
  const first = await owner.action(api.whatChanged.command, done);
  expect(first).toEqual({ ok: true, data: { id: 'first-answer' } });
  expect(await owner.action(api.whatChanged.command, done)).toEqual(first);
  expect(attempts).toBe(2);

  reply = 'refused';
  const refused = { ...call, operationId: 'manual-refused-1234' };
  expect(await owner.action(api.whatChanged.command, refused)).toMatchObject({ ok: false });
  reply = 'accepted';
  expect(await owner.action(api.whatChanged.command, { ...refused, operationId: 'manual-retried-1234' })).toMatchObject({ ok: true });
  expect(attempts).toBe(4);

  reply = 'server-error';
  const ambiguous = { ...call, operationId: 'manual-server-error-1234' };
  await expect(owner.action(api.whatChanged.command, ambiguous)).rejects.toThrow('may have acted');
  reply = 'accepted';
  await expect(owner.action(api.whatChanged.command, ambiguous)).rejects.toThrow('may have acted');
  expect(attempts).toBe(5);
});
