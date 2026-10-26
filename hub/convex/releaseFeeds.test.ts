import { createHmac } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';

// What the KRNL OS GitHub App hands on to a linked what changed? product (KOB-44).

const SECRET = 'webhook-secret';
const INSTALLATION = 77;
const REPO = { id: 501, full_name: 'krnl/tool', default_branch: 'main', private: true };
const ENV = {
  GITHUB_WEBHOOK_SECRET: SECRET,
  WHAT_CHANGED_ORIGINS: 'https://changes.example.com',
  WHAT_CHANGED_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64'),
};

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

type Sent = {
  command: string;
  maxRole: string;
  productId: string;
  actor: { id: string; name: string };
  args: { productId: string; capture: Record<string, unknown> };
};

async function world() {
  Object.assign(process.env, ENV);
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const editor = await signIn(t, 'Editor');
  const outsider = await signIn(t, 'Outsider');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Releases' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Tool' });
  const ownerId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  await t.run(async (ctx) => {
    const user = await ctx.db
      .query('users')
      .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', 'test|Editor'))
      .unique();
    const memberId = await ctx.db.insert('members', {
      workspaceId,
      userId: user!._id,
      name: 'Editor',
      kind: 'human',
      role: 'member',
    });
    await ctx.db.insert('grants', {
      workspaceId,
      memberId,
      projectId,
      perms: { chat: 'none', issues: 'edit', docs: 'edit', boards: 'none', agents: 'none' },
    });
  });

  // what changed?: links answer with the product; github.capture answers with `reply`.
  const sent: Sent[] = [];
  const state = { reply: { ok: true, data: { captured: 1, already: 0, bots: 0, skipped: 0 } } as unknown };
  vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
    if (!String(url).startsWith('https://changes.example.com/')) throw new Error(`unexpected fetch ${String(url)}`);
    if (typeof init.body !== 'string') throw new Error('Expected JSON request body');
    const body = JSON.parse(init.body);
    if (body.command !== 'github.capture')
      return Response.json({ ok: true, data: { products: [{ id: 'tool-product' }] } });
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer scoped-secret');
    sent.push(body);
    return Response.json(state.reply);
  });
  await owner.action(api.whatChanged.link, {
    projectId,
    origin: 'https://changes.example.com',
    productId: 'tool-product',
    token: 'scoped-secret',
  });

  const repoId = await t.run(async (ctx) => {
    await ctx.db.insert('githubInstallations', {
      workspaceId,
      installationId: INSTALLATION,
      account: 'krnl',
      accountType: 'Organization',
      addedBy: ownerId,
    });
    return await ctx.db.insert('githubRepos', {
      workspaceId,
      projectId,
      installationId: INSTALLATION,
      repoId: REPO.id,
      fullName: REPO.full_name,
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: ownerId,
    });
  });

  let n = 0;
  const send = async (event: string, payload: object, installation = INSTALLATION) => {
    const body = JSON.stringify({ installation: { id: installation }, repository: REPO, ...payload });
    const response = await t.fetch('/api/github/webhook', {
      method: 'POST',
      body,
      headers: {
        'x-github-event': event,
        'x-github-delivery': `d-${++n}`,
        'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
      },
    });
    expect(response.status).toBe(200);
    await t.finishAllScheduledFunctions(() => {});
  };
  const choose = (mode: 'off' | 'pulls' | 'pushes', id: Id<'githubRepos'> = repoId) =>
    owner.mutation(api.releaseFeeds.set, { projectId, productId: 'tool-product', githubRepoId: id, mode });
  const feeds = () => owner.query(api.releaseFeeds.list, { projectId, productId: 'tool-product' });
  return { t, owner, editor, outsider, workspaceId, projectId, ownerId, repoId, sent, state, send, choose, feeds };
}

const merged = (o: { action?: string; merged?: boolean; number?: number } = {}) => ({
  action: o.action ?? 'closed',
  pull_request: {
    number: o.number ?? 9,
    title: 'Faster search',
    body: 'Search answers in under a second.',
    html_url: `https://github.com/krnl/tool/pull/${o.number ?? 9}`,
    user: { login: 'priya' },
    head: { ref: 'tool-1-search', sha: 'aaa' },
    draft: false,
    merged: o.merged ?? true,
    merged_at: o.merged === false ? null : '2026-10-10T10:00:00Z',
    state: 'closed',
    updated_at: '2026-10-10T10:00:00Z',
  },
});
const push = (ref: string, count: number) => ({
  ref,
  commits: Array.from({ length: count }, (_, i) => ({
    id: `sha${i}`,
    message: `Change ${i}`,
    url: `https://github.com/krnl/tool/commit/sha${i}`,
    timestamp: '2026-10-10T10:00:00Z',
    author: { username: 'priya' },
  })),
});

test('a repository sends merged pull requests to the product as GitHub, and nothing else', async () => {
  const w = await world();
  expect(await w.feeds()).toMatchObject({
    canManage: true,
    repos: [{ fullName: 'krnl/tool', defaultBranch: 'main', mode: 'off' }],
  });

  await w.send('pull_request', merged());
  expect(w.sent).toHaveLength(0); // nothing chosen yet

  await w.choose('pulls');
  await w.send('pull_request', merged({ action: 'opened', merged: false }));
  await w.send('pull_request', merged({ action: 'closed', merged: false }));
  await w.send('push', push('refs/heads/main', 2));
  expect(w.sent).toHaveLength(0); // opened, closed unmerged, and a push in pulls mode

  await w.send('pull_request', merged());
  expect(w.sent).toEqual([
    {
      command: 'github.capture',
      productId: 'tool-product',
      maxRole: 'editor',
      actor: { id: 'github', name: 'GitHub' },
      args: {
        productId: 'tool-product',
        capture: {
          repository: 'krnl/tool',
          event: 'pull',
          pull: {
            number: 9,
            title: 'Faster search',
            body: 'Search answers in under a second.',
            url: 'https://github.com/krnl/tool/pull/9',
            mergedAt: Date.parse('2026-10-10T10:00:00Z'),
            author: 'priya',
          },
        },
      },
    },
  ]);
  expect((await w.feeds())!.repos[0]).toMatchObject({ mode: 'pulls', last: { ok: true, message: '1 captured.' } });

  // what changed? refusing is said where the choice is made.
  w.state.reply = {
    ok: false,
    error: { code: 'forbidden', message: 'krnl/tool is not one of this product’s repositories.' },
  };
  await w.send('pull_request', merged({ number: 10 }));
  expect((await w.feeds())!.repos[0].last).toMatchObject({
    ok: false,
    message: 'krnl/tool is not one of this product’s repositories.',
  });
});

test('pushes go only from the default branch, with how many commits GitHub left out', async () => {
  const w = await world();
  await w.choose('pushes');
  await w.send('push', push('refs/heads/tool-2-work', 3));
  await w.send('pull_request', merged());
  expect(w.sent).toHaveLength(0);

  await w.send('push', push('refs/heads/main', 101));
  expect(w.sent).toHaveLength(1);
  const capture = w.sent[0].args.capture as {
    event: string;
    commits: { sha: string; author?: string }[];
    dropped: number;
  };
  expect(capture.event).toBe('push');
  expect(capture.commits).toHaveLength(100);
  expect(capture.commits[0]).toMatchObject({ sha: 'sha0', author: 'priya' });
  expect(capture.dropped).toBe(1);
});

test('only owners and admins choose; members see; outsiders and other products get nothing', async () => {
  const w = await world();
  await expect(
    w.editor.mutation(api.releaseFeeds.set, {
      projectId: w.projectId,
      productId: 'tool-product',
      githubRepoId: w.repoId,
      mode: 'pulls',
    }),
  ).rejects.toThrow('Only an owner or admin');
  await w.choose('pulls');
  expect(
    await w.editor.query(api.releaseFeeds.list, { projectId: w.projectId, productId: 'tool-product' }),
  ).toMatchObject({
    canManage: false,
    repos: [{ mode: 'pulls' }],
  });
  expect(
    await w.outsider.query(api.releaseFeeds.list, { projectId: w.projectId, productId: 'tool-product' }),
  ).toBeNull();
  expect(await w.owner.query(api.releaseFeeds.list, { projectId: w.projectId, productId: 'other-product' })).toBeNull();
  await expect(
    w.owner.mutation(api.releaseFeeds.set, {
      projectId: w.projectId,
      productId: 'other-product',
      githubRepoId: w.repoId,
      mode: 'pulls',
    }),
  ).rejects.toThrow('not linked');

  // A repository of another project cannot be pointed at this product.
  const otherProject = await w.owner.mutation(api.projects.create, { workspaceId: w.workspaceId, name: 'Other' });
  const elsewhere = await w.t.run((ctx) =>
    ctx.db.insert('githubRepos', {
      workspaceId: w.workspaceId,
      projectId: otherProject,
      installationId: INSTALLATION,
      repoId: 502,
      fullName: 'krnl/other',
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: w.ownerId,
    }),
  );
  await expect(w.choose('pulls', elsewhere)).rejects.toThrow('not connected to this project');
});

test('the same repository installed for another account sends nothing here', async () => {
  const w = await world();
  await w.choose('pulls');
  await w.send('pull_request', merged(), 999);
  expect(w.sent).toHaveLength(0);
});

test('a feed goes with its repository, its product link and its installation', async () => {
  const w = await world();
  const count = () => w.t.run(async (ctx) => (await ctx.db.query('releaseFeeds').take(10)).length);

  await w.choose('pulls');
  await w.choose('off');
  expect(await count()).toBe(0);

  await w.choose('pulls');
  await w.owner.mutation(api.github.unlinkRepo, { id: w.repoId });
  expect(await count()).toBe(0);

  const again = await w.t.run((ctx) =>
    ctx.db.insert('githubRepos', {
      workspaceId: w.workspaceId,
      projectId: w.projectId,
      installationId: INSTALLATION,
      repoId: REPO.id,
      fullName: REPO.full_name,
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: w.ownerId,
    }),
  );
  await w.choose('pulls', again);
  await w.send('installation_repositories', { action: 'removed', repositories_removed: [{ id: REPO.id }] });
  expect(await count()).toBe(0);

  const third = await w.t.run((ctx) =>
    ctx.db.insert('githubRepos', {
      workspaceId: w.workspaceId,
      projectId: w.projectId,
      installationId: INSTALLATION,
      repoId: REPO.id,
      fullName: REPO.full_name,
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: w.ownerId,
    }),
  );
  await w.choose('pulls', third);
  await w.owner.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(await count()).toBe(0);
});
