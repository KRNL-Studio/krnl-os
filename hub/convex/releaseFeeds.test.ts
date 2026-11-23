import { createHmac } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { linksOf } from './whatChanged';
import { seal, unseal } from './lib/whatChanged';
import { dropRepo, sending } from './lib/releaseFeeds';
import { sha256 } from './keys';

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

  // what changed?: github.capture answers with `reply`, and a link with the product. `commands` is every command sent.
  const sent: Sent[] = [];
  const commands: string[] = [];
  const origins: string[] = [];
  const state = { reply: { ok: true, data: { captured: 1, already: 0, bots: 0, skipped: 0 } } as unknown, loseReply: false };
  vi.stubGlobal('fetch', async (url: unknown, init: RequestInit) => {
    const origin = new URL(String(url)).origin;
    if (!['https://changes.example.com', 'https://other.example.com'].includes(origin))
      throw new Error(`unexpected fetch ${String(url)}`);
    if (typeof init.body !== 'string') throw new Error('Expected JSON request body');
    const body = JSON.parse(init.body);
    commands.push(body.command);
    if (body.command !== 'github.capture')
      return Response.json({ ok: true, data: { products: [{ id: 'tool-product' }] } });
    // The product's token, or the one that replaces it when the product is enabled again.
    expect(['Bearer scoped-secret', 'Bearer rotated-secret']).toContain(new Headers(init.headers).get('authorization'));
    sent.push(body);
    origins.push(origin);
    if (state.loseReply) throw new TypeError('provider accepted and closed the connection');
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
  const send = async (event: string, payload: object, installation = INSTALLATION, delivery = `d-${++n}`) => {
    const body = JSON.stringify({ installation: { id: installation }, repository: REPO, ...payload });
    const response = await t.fetch('/api/github/webhook', {
      method: 'POST',
      body,
      headers: {
        'x-github-event': event,
        'x-github-delivery': delivery,
        'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
      },
    });
    expect(response.status).toBe(200);
    await t.finishAllScheduledFunctions(() => {});
  };
  const choose = (mode: 'off' | 'pulls' | 'pushes', id: Id<'githubRepos'> = repoId) =>
    owner.mutation(api.releaseFeeds.set, { projectId, productId: 'tool-product', githubRepoId: id, mode });
  const feeds = () => owner.query(api.releaseFeeds.list, { projectId, productId: 'tool-product' });
  const queue = () => t.run((ctx) => ctx.db.query('releaseFeedQueue').take(200));
  /** The job a retry left for later, run now. */
  const tryAgain = (queueId: Id<'releaseFeedQueue'>) => owner.action(internal.releaseFeeds.forward, { queueId });
  const finish = () => t.finishAllScheduledFunctions(() => {});
  return {
    t,
    owner,
    editor,
    outsider,
    workspaceId,
    projectId,
    ownerId,
    repoId,
    sent,
    commands,
    origins,
    state,
    send,
    choose,
    feeds,
    queue,
    tryAgain,
    finish,
  };
}

const UNREACHABLE = {
  ok: false,
  error: { code: 'service_unreachable', message: 'what changed? could not be reached.' },
};
const CAPTURED = { ok: true, data: { captured: 1, already: 0, bots: 0, skipped: 0 } };
const repoRow = (w: Awaited<ReturnType<typeof world>>, projectId = w.projectId, repoId = REPO.id) =>
  w.t.run((ctx) =>
    ctx.db.insert('githubRepos', {
      workspaceId: w.workspaceId,
      projectId,
      installationId: INSTALLATION,
      repoId,
      fullName: repoId === REPO.id ? REPO.full_name : `krnl/repo-${repoId}`,
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: w.ownerId,
    }),
  );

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
    merge_commit_sha: o.merged === false ? null : `squash${o.number ?? 9}`,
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
            mergeSha: 'squash9',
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
  expect((await w.feeds())!.repos[0]).toMatchObject({
    waiting: 0,
    stopped: 1,
    last: { ok: false, message: 'krnl/tool is not one of this product’s repositories.' },
  });
  expect(await w.queue()).toMatchObject([{ state: 'stopped', tries: 0 }]);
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
  const elsewhere = await repoRow(w, otherProject, 502);
  await expect(w.choose('pulls', elsewhere)).rejects.toThrow('not connected to this project');
});

test('the same repository installed for another account sends nothing here', async () => {
  const w = await world();
  await w.choose('pulls');
  await w.send('pull_request', merged(), 999);
  expect(w.sent).toHaveLength(0);
});

test('a feed goes with its repository, its product link and its installation, with the changes it holds', async () => {
  const w = await world();
  const count = () =>
    w.t.run(async (ctx) => [
      (await ctx.db.query('releaseFeeds').take(10)).length,
      (await ctx.db.query('releaseFeedQueue').take(10)).length,
    ]);
  /** One change what changed? keeps refusing, so it stays with the feed. */
  let pull = 8;
  const stall = async () => {
    w.state.reply = { ok: false, error: { code: 'forbidden', message: 'Not today.' } };
    await w.send('pull_request', merged({ number: ++pull }));
    expect(await count()).toEqual([1, 1]);
  };

  await w.choose('pulls');
  await stall();
  await w.choose('off');
  expect(await count()).toEqual([0, 0]);

  await w.choose('pulls');
  await stall();
  await w.owner.mutation(api.github.unlinkRepo, { id: w.repoId });
  expect(await count()).toEqual([0, 0]);

  await w.choose('pulls', await repoRow(w));
  await stall();
  await w.send('installation_repositories', { action: 'removed', repositories_removed: [{ id: REPO.id }] });
  expect(await count()).toEqual([0, 0]);

  await w.choose('pulls', await repoRow(w));
  await stall();
  await w.owner.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(await count()).toEqual([0, 0]);
});

test('a change what changed? cannot take yet waits, is tried five more times, then waits for Send again', async () => {
  const w = await world();
  await w.choose('pulls');
  w.state.reply = UNREACHABLE;
  await w.send('pull_request', merged());
  const [row] = await w.queue();
  expect(row).toMatchObject({ state: 'waiting', tries: 1 });
  expect((await w.feeds())!.repos[0]).toMatchObject({
    waiting: 1,
    stopped: 0,
    last: { ok: false, message: 'what changed? could not be reached. Trying again in a minute.' },
  });

  // The next try gets through.
  w.state.reply = CAPTURED;
  await w.tryAgain(row._id);
  expect(await w.queue()).toEqual([]);
  expect(w.sent).toHaveLength(2);
  expect((await w.feeds())!.repos[0]).toMatchObject({
    waiting: 0,
    stopped: 0,
    last: { ok: true, message: '1 captured.' },
  });

  // One that never gets through stops after the first try and five more.
  w.state.reply = UNREACHABLE;
  await w.send('pull_request', merged({ number: 10 }));
  const [next] = await w.queue();
  for (let i = 0; i < 5; i++) await w.tryAgain(next._id);
  expect(await w.queue()).toMatchObject([{ state: 'stopped', tries: 5 }]);
  expect(w.sent).toHaveLength(8);
  await w.tryAgain(next._id); // a job left over from before it stopped sends nothing
  expect(w.sent).toHaveLength(8);
  expect((await w.feeds())!.repos[0]).toMatchObject({
    waiting: 0,
    stopped: 1,
    last: { ok: false, message: 'what changed? could not be reached.' },
  });

  const again = { projectId: w.projectId, productId: 'tool-product', githubRepoId: w.repoId };
  await expect(w.editor.mutation(api.releaseFeeds.retry, again)).rejects.toThrow('Only an owner or admin');
  w.state.reply = CAPTURED;
  expect(await w.owner.mutation(api.releaseFeeds.retry, again)).toBe(1);
  await w.finish();
  expect(w.sent).toHaveLength(9);
  expect(w.sent[8].args.capture).toMatchObject({ event: 'pull', pull: { number: 10 } });
  expect(await w.queue()).toEqual([]);
  expect((await w.feeds())!.repos[0]).toMatchObject({ waiting: 0, stopped: 0 });
});

test('a project being deleted for good queues and sends nothing more (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  // A change queued before the deletion began, still waiting for its try.
  const queueId = await w.t.run(async (ctx) => {
    const feed = (await ctx.db.query('releaseFeeds').take(1))[0];
    return await ctx.db.insert('releaseFeedQueue', {
      workspaceId: w.workspaceId,
      projectId: w.projectId,
      feedId: feed._id,
      capture: {},
      state: 'waiting',
      tries: 0,
      due: Date.now(),
    });
  });
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { status: 'archived', deletingAt: Date.now() }));
  await w.send('pull_request', merged());
  await w.tryAgain(queueId);
  expect(w.sent).toHaveLength(0);
  expect(await w.queue()).toEqual([]);
});

/** A change waiting for its try, as queueFeeds leaves it. */
const waiting = (w: Awaited<ReturnType<typeof world>>) =>
  w.t.run(async (ctx) => {
    const feed = (await ctx.db.query('releaseFeeds').take(1))[0];
    return await ctx.db.insert('releaseFeedQueue', {
      workspaceId: w.workspaceId,
      projectId: w.projectId,
      feedId: feed._id,
      capture: { event: 'pull' },
      state: 'waiting',
      tries: 0,
      due: Date.now(),
    });
  });

/** Its try, begun as the forward job begins it. */
const begun = async (w: Awaited<ReturnType<typeof world>>, queueId: Id<'releaseFeedQueue'>) =>
  ((await w.t.mutation(internal.releaseFeeds.begin, { queueId })) as { sendId: Id<'releaseSends'> }).sendId;
// Old workers could leave overlapping holds. Seed that legacy state after proving
// the current begin refuses the overlap.
const legacyOverlap = async (w: Awaited<ReturnType<typeof world>>, queueId: Id<'releaseFeedQueue'>) => {
  expect(await w.t.mutation(internal.releaseFeeds.begin, { queueId })).toBeNull();
  await w.t.run((ctx) => ctx.db.patch('releaseFeedQueue', queueId, { sendId: undefined }));
  return await begun(w, queueId);
};
const answer = (
  w: Awaited<ReturnType<typeof world>>,
  queueId: Id<'releaseFeedQueue'>,
  sendId: Id<'releaseSends'>,
  said: { ok: boolean; again: boolean },
) =>
  w.t.mutation(internal.releaseFeeds.answered, {
    queueId,
    sendId,
    used: '',
    at: Date.now(),
    message: 'Said.',
    ...said,
  });
const going = (w: Awaited<ReturnType<typeof world>>) =>
  w.t.run(async (ctx) => (await sending(ctx, w.projectId)) !== undefined);
const sends = (w: Awaited<ReturnType<typeof world>>) => w.t.run((ctx) => ctx.db.query('releaseSends').take(10));
/** Every try, and every hold, as if what changed? could no longer be reached by any of them. */
const expire = (w: Awaited<ReturnType<typeof world>>) =>
  w.t.run(async (ctx) => {
    for (const send of await ctx.db.query('releaseSends').take(10))
      await ctx.db.patch('releaseSends', send._id, { until: Date.now() - 1 });
  });

test('a project is not deleted while a change may still be on its way to what changed? (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const remove = () =>
    w.owner.mutation(api.deleteForever.remove, { target: { kind: 'project', id: w.projectId }, confirm: 'Tool' });

  // Its try has begun. Unlinking does not stop it, and its queue row goes with the feed.
  const queueId = await waiting(w);
  const sendId = await begun(w, queueId);
  await w.owner.action(api.whatChanged.unlink, { projectId: w.projectId, productId: 'tool-product' });
  expect(await w.queue()).toEqual([]);
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { status: 'archived' }));
  await expect(remove()).rejects.toThrow(/may still be on its way to what changed\?/);

  // A try that timed out may still be going there, so it holds until it could no longer arrive.
  await answer(w, queueId, sendId, { ok: false, again: true });
  expect((await sends(w)).map((x) => x._id)).toContain(sendId);
  await expect(remove()).rejects.toThrow(/may still be on its way/);
  await expire(w);
  expect(await going(w)).toBe(false);
  await w.t.mutation(internal.releaseFeeds.sweep, {});
  expect(await w.t.run((ctx) => ctx.db.query('releaseSends').take(5))).toEqual([]);
  await remove();
  expect(await w.t.run((ctx) => ctx.db.get('projects', w.projectId))).toBeNull();
});

test('each try of a change holds until what changed? answers that one, whatever removes its feed (KOB-35)', async () => {
  for (const removal of ['off', 'repository', 'webhook'] as const) {
    const w = await world();
    await w.choose('pulls');
    const queueId = await waiting(w);
    // The first job, late, and the sweep's try in its place are both on their way.
    const first = await begun(w, queueId);
    const second = await legacyOverlap(w, queueId);
    if (removal === 'off') await w.choose('off');
    if (removal === 'repository') await w.t.run((ctx) => dropRepo(ctx, w.repoId));
    if (removal === 'webhook')
      await w.send('installation_repositories', {
        action: 'removed',
        repositories_removed: [{ id: REPO.id, full_name: REPO.full_name }],
      });
    expect(await w.t.run((ctx) => ctx.db.query('releaseFeeds').take(5))).toEqual([]);
    const ids = async () => (await sends(w)).map((x) => x._id);
    // Each try, and a hold for the waiting change that went with its feed.
    expect(await ids()).toHaveLength(3);
    await answer(w, queueId, first, { ok: true, again: false });
    expect(await ids()).not.toContain(first);
    expect(await ids()).toContain(second);
    await answer(w, queueId, second, { ok: false, again: false });
    const [hold] = await sends(w);
    expect(await ids()).toEqual([hold._id]);
    // As long as what changed?'s server may go on with a try: Vercel lets it run 800 seconds at most.
    expect(hold.until).toBeGreaterThan(Date.now() + 840_000);
    await expire(w);
    expect(await going(w)).toBe(false);
  }
});

test('a change still waiting when its feed goes holds the deletion, though no try of it was recorded (KOB-35)', async () => {
  // Its try began before tries were recorded: the version this one replaces sent it.
  const w = await world();
  await w.choose('pulls');
  await waiting(w);
  await w.owner.action(api.whatChanged.unlink, { projectId: w.projectId, productId: 'tool-product' });
  expect(await going(w)).toBe(true);
  await expire(w);
  expect(await going(w)).toBe(false);
  // With nothing waiting, a feed goes without a hold.
  const v = await world();
  await v.choose('pulls');
  await v.choose('off');
  expect(await going(v)).toBe(false);
});

test('a change refused while its product is re-enabled goes again with the new token, as no try (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const refused = { ok: false, error: { code: 'unauthorized', message: 'That token was revoked.' } };
  const link = async () => linksOf((await w.t.run((ctx) => ctx.db.get('projects', w.projectId)))!)[0];
  // Re-enabling revokes the old token before the new one is saved.
  const until = Date.now() + 60_000;
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'enabling', until, productId: 'tool-product' } }),
  );
  w.state.reply = refused;
  await w.send('pull_request', merged());
  const [row] = await w.queue();
  expect(row).toMatchObject({ state: 'waiting', tries: 0, relinks: 1 });
  expect(row.due).toBeGreaterThanOrEqual(until);
  // The new token is saved, and the change goes with it.
  const saved = await link();
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, {
      whatChangedLease: undefined,
      whatChanged: [{ ...saved, credential: seal('rotated-secret', w.projectId) }],
    }),
  );
  w.state.reply = CAPTURED;
  await w.tryAgain(row._id);
  expect(await w.queue()).toEqual([]);
  expect(w.sent).toHaveLength(2);

  // Refused with a token replaced since the try began, it goes again at once.
  w.state.reply = refused;
  const queueId = await waiting(w);
  const sendId = await begun(w, queueId);
  const old = await link();
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, {
      whatChanged: [{ ...old, credential: seal('scoped-secret', w.projectId) }],
    }),
  );
  await w.t.mutation(internal.releaseFeeds.answered, {
    queueId,
    sendId,
    used: await sha256(`${old.origin}\n${unseal(old.credential, w.projectId)}`),
    at: Date.now(),
    ok: false,
    again: false,
    message: 'That token was revoked.',
  });
  await w.finish();
  // Its next try was refused with the token it holds now, so it stops as any refusal does.
  expect(await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId))).toMatchObject({ state: 'stopped', tries: 0 });
  expect(w.sent).toHaveLength(3);
});

test('a refusal goes again only for its own product’s new token, and only three times (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  w.state.reply = { ok: false, error: { code: 'unauthorized', message: 'That token was revoked.' } };
  let leases = 0;
  const lease = (productId?: string) =>
    w.t.run((ctx) =>
      ctx.db.patch('projects', w.projectId, {
        whatChangedLease: { id: `change-${++leases}`, until: Date.now() + 60_000, productId },
      }),
    );
  const once = async () => {
    const queueId = await waiting(w);
    await w.tryAgain(queueId);
    return (await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId)))!;
  };
  // Enabling another product leaves this one's token alone.
  await lease('another-product');
  expect(await once()).toMatchObject({ state: 'stopped' });
  // An enable that names no product may find this one by its address and replace its token, so it waits for that.
  await lease(undefined);
  expect(await once()).toMatchObject({ state: 'waiting', tries: 0, relinks: 1 });
  // The same token sealed again is not a new one.
  await w.t.run(async (ctx) => {
    const [link] = linksOf((await ctx.db.get('projects', w.projectId))!);
    await ctx.db.patch('projects', w.projectId, {
      whatChangedLease: undefined,
      whatChanged: [{ ...link, credential: seal('scoped-secret', w.projectId) }],
    });
  });
  expect(await once()).toMatchObject({ state: 'stopped' });
  // Its own product's token being replaced, again and again, sends it again three times at most.
  const queueId = await waiting(w);
  for (let i = 0; i < 4; i++) {
    await lease('tool-product');
    await w.tryAgain(queueId);
  }
  expect(await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId))).toMatchObject({
    state: 'stopped',
    tries: 0,
    relinks: 3,
  });
  // Send again starts it afresh, and the token being replaced again sends it again.
  await w.owner.mutation(api.releaseFeeds.retry, {
    projectId: w.projectId,
    productId: 'tool-product',
    githubRepoId: w.repoId,
  });
  await w.finish();
  expect(await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId))).toMatchObject({
    state: 'waiting',
    tries: 0,
    relinks: 1,
  });
});

test('tries that overlap answer once between them, and one that got the change there settles it (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const row = (queueId: Id<'releaseFeedQueue'>) => w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId));
  // A late job and the sweep's try in its place are both refused while the product's token is replaced.
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, {
      whatChangedLease: { id: 'enabling', until: Date.now() + 60_000, productId: 'tool-product' },
    }),
  );
  const queueId = await waiting(w);
  const late = await begun(w, queueId);
  const latest = await legacyOverlap(w, queueId);
  await answer(w, queueId, latest, { ok: false, again: false });
  expect(await row(queueId)).toMatchObject({ state: 'waiting', relinks: 1 });
  await answer(w, queueId, late, { ok: false, again: false });
  expect(await row(queueId)).toMatchObject({ state: 'waiting', relinks: 1 });
  // A refusal that comes once the change to the link is over does not stop a try begun after it.
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: undefined }));
  const next = await begun(w, queueId);
  await answer(w, queueId, late, { ok: false, again: false });
  await answer(w, queueId, latest, { ok: false, again: true });
  expect(await row(queueId)).toMatchObject({ state: 'waiting', tries: 0, relinks: 1, sendId: next });
  expect(await sends(w)).toHaveLength(1);
  // Whichever try got it there, the change is sent.
  await legacyOverlap(w, queueId);
  await answer(w, queueId, next, { ok: true, again: false });
  expect(await row(queueId)).toBeNull();
});

test('one change to the link counts once, however many tries it refuses, even at the cap (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const row = (queueId: Id<'releaseFeedQueue'>) => w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId));
  const enabling = (id: string) =>
    w.t.run((ctx) =>
      ctx.db.patch('projects', w.projectId, {
        whatChangedLease: { id, until: Date.now() + 60_000, productId: id === 'unnamed' ? undefined : 'tool-product' },
      }),
    );
  for (const lease of ['named', 'unnamed']) {
    await enabling(lease);
    const queueId = await waiting(w);
    // Two earlier changes have used two of its three.
    await w.t.run((ctx) => ctx.db.patch('releaseFeedQueue', queueId, { relinks: 2 }));
    // The sweep's try is refused, then a late job begins after it and is refused during the same change.
    await answer(w, queueId, await begun(w, queueId), { ok: false, again: false });
    expect(await row(queueId)).toMatchObject({ state: 'waiting', relinks: 3 });
    await answer(w, queueId, await begun(w, queueId), { ok: false, again: false });
    expect(await row(queueId)).toMatchObject({ state: 'waiting', relinks: 3 });
    // The change is done, and the try it was waiting for goes with the new token.
    await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: undefined }));
    await w.tryAgain(queueId);
    expect(await row(queueId)).toBeNull();
  }
});

/** The product's link saved with `token` by the change holding `lease`, which then ends, as enabling it again does. */
const relinked = async (w: Awaited<ReturnType<typeof world>>, lease: string, token: string) => {
  await w.t.mutation(internal.whatChanged.save, {
    projectId: w.projectId,
    lease,
    changedThere: true,
    put: { origin: 'https://changes.example.com', productId: 'tool-product', credential: seal(token, w.projectId) },
  });
  await w.t.mutation(internal.whatChanged.release, { projectId: w.projectId, lease });
};
/** A try that went with `token` refused, as a revoked token is. */
const refusedWith = async (
  w: Awaited<ReturnType<typeof world>>,
  queueId: Id<'releaseFeedQueue'>,
  sendId: Id<'releaseSends'>,
  token: string,
) =>
  w.t.mutation(internal.releaseFeeds.answered, {
    queueId,
    sendId,
    used: await sha256(`https://changes.example.com\n${token}`),
    at: Date.now(),
    ok: false,
    again: false,
    message: 'That token was revoked.',
  });
const holding = (w: Awaited<ReturnType<typeof world>>, id: string, productId?: string) =>
  w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, { whatChangedLease: { id, until: Date.now() + 60_000, productId } }),
  );

test('a change to the link is the same change once it is saved, so tries refused either side count once (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const row = (queueId: Id<'releaseFeedQueue'>) => w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId));
  let token = 'scoped-secret';
  for (const productId of ['tool-product', undefined]) {
    const lease = productId ? 'named' : 'unnamed';
    await holding(w, lease, productId);
    const queueId = await waiting(w);
    // Two earlier changes have used two of its three.
    await w.t.run((ctx) => ctx.db.patch('releaseFeedQueue', queueId, { relinks: 2 }));
    // The sweep's try is refused while the token is being replaced.
    await refusedWith(w, queueId, await begun(w, queueId), token);
    expect(await row(queueId)).toMatchObject({ state: 'waiting', relinks: 3 });
    // A late job begins with the old token, and is refused once the new one is saved and the change is over.
    const late = await begun(w, queueId);
    const old = token;
    token = token === 'scoped-secret' ? 'rotated-secret' : 'scoped-secret';
    await relinked(w, lease, token);
    await refusedWith(w, queueId, late, old);
    expect(await row(queueId)).toMatchObject({ state: 'waiting', relinks: 3 });
    // The resend the change scheduled, for when it ended, goes with the new token.
    await w.tryAgain(queueId);
    expect(await row(queueId)).toBeNull();
  }
});

test('each change to the link counts, even one back to a token it had before (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const row = (queueId: Id<'releaseFeedQueue'>) => w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId));
  const queueId = await waiting(w);
  // A try is refused because the token was replaced after it began. Its resend cannot reach what changed?, so it
  // waits a minute.
  w.state.reply = UNREACHABLE;
  const first = await begun(w, queueId);
  await holding(w, 'first', 'tool-product');
  await relinked(w, 'first', 'rotated-secret');
  await refusedWith(w, queueId, first, 'scoped-secret');
  await w.finish();
  expect(await row(queueId)).toMatchObject({ state: 'waiting', tries: 1, relinks: 1 });
  // The token goes back, a try begins with it, and the token is replaced with the first new one again.
  await holding(w, 'second', 'tool-product');
  await relinked(w, 'second', 'scoped-secret');
  const next = await begun(w, queueId);
  await holding(w, 'third', 'tool-product');
  await relinked(w, 'third', 'rotated-secret');
  // That is a new change, so it goes again at once rather than waiting for the minute or the sweep.
  w.state.reply = CAPTURED;
  await refusedWith(w, queueId, next, 'scoped-secret');
  await w.finish();
  expect(await row(queueId)).toBeNull();
});

test('a change that got there is settled even after a newer try stopped it (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const queueId = await waiting(w);
  const late = await begun(w, queueId);
  const latest = await legacyOverlap(w, queueId);
  // Refused with the link as it is, so it stops.
  await w.t.mutation(internal.releaseFeeds.answered, {
    queueId,
    sendId: latest,
    used: await sha256('https://changes.example.com\nscoped-secret'),
    at: Date.now(),
    ok: false,
    again: false,
    message: 'krnl/tool is not one of this product’s repositories.',
  });
  expect(await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId))).toMatchObject({ state: 'stopped' });
  await answer(w, queueId, late, { ok: true, again: false });
  expect(await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId))).toBeNull();
  expect((await w.feeds())!.repos[0].last).toMatchObject({ ok: true });
});

test('a change whose link cannot be read stops and says why, and is not left for the sweep (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  const relink = (credential: string) =>
    w.t.run(async (ctx) => {
      const [link] = linksOf((await ctx.db.get('projects', w.projectId))!);
      await ctx.db.patch('projects', w.projectId, { whatChanged: [{ ...link, credential }] });
    });
  const row = async (queueId: Id<'releaseFeedQueue'>) => w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId));
  const last = async () => (await w.feeds())!.repos[0].last;

  // Sealed for another project, its token is never read, so nothing is sent.
  await relink(seal('scoped-secret', 'another-project'));
  const queueId = await waiting(w);
  await w.tryAgain(queueId);
  expect(await row(queueId)).toMatchObject({ state: 'stopped', tries: 0 });
  expect(await last()).toMatchObject({ ok: false, message: expect.stringMatching(/could not read its link/) });
  expect(await sends(w)).toEqual([]);

  // With no encryption key, it says that.
  await relink(seal('scoped-secret', w.projectId));
  delete process.env.WHAT_CHANGED_ENCRYPTION_KEY;
  const next = await waiting(w);
  await w.tryAgain(next);
  expect(await row(next)).toMatchObject({ state: 'stopped' });
  expect(await last()).toMatchObject({ message: expect.stringMatching(/encryption is not configured/) });
  expect(w.sent).toEqual([]);

  // A refusal answered once the link can no longer be read is settled all the same.
  process.env.WHAT_CHANGED_ENCRYPTION_KEY = ENV.WHAT_CHANGED_ENCRYPTION_KEY;
  const third = await waiting(w);
  const sendId = await begun(w, third);
  await relink(seal('scoped-secret', 'another-project'));
  await answer(w, third, sendId, { ok: false, again: false });
  expect(await row(third)).toMatchObject({ state: 'stopped' });
  expect(await sends(w)).toEqual([]);
});

test('a refusal from the address a product was moved away from goes again to its new one (KOB-35)', async () => {
  const w = await world();
  await w.choose('pulls');
  process.env.WHAT_CHANGED_ORIGINS = 'https://changes.example.com,https://other.example.com';
  w.state.reply = { ok: false, error: { code: 'unauthorized', message: 'That token was revoked.' } };
  const queueId = await waiting(w);
  const sendId = await begun(w, queueId);
  // The product is linked again at another address that takes the same token.
  await w.t.run(async (ctx) => {
    const [link] = linksOf((await ctx.db.get('projects', w.projectId))!);
    await ctx.db.patch('projects', w.projectId, { whatChanged: [{ ...link, origin: 'https://other.example.com' }] });
  });
  await w.t.mutation(internal.releaseFeeds.answered, {
    queueId,
    sendId,
    used: await sha256('https://changes.example.com\nscoped-secret'),
    at: Date.now(),
    ok: false,
    again: false,
    message: 'That token was revoked.',
  });
  w.state.reply = CAPTURED;
  await w.finish();
  expect(await w.t.run((ctx) => ctx.db.get('releaseFeedQueue', queueId))).toBeNull();
  expect(w.origins).toEqual(['https://other.example.com']);
});

test("a change to the project's products holds nothing up on its way to what changed? (KOB-35)", async () => {
  const w = await world();
  await w.choose('pulls');
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'linking', until: Date.now() + 60_000 } }),
  );
  await w.send('pull_request', merged());
  expect(w.sent).toHaveLength(1);
  expect(await going(w)).toBe(false);
});

test('a link saved after its lease ran out, or into a project being deleted, is refused (KOB-35)', async () => {
  const w = await world();
  const save = () =>
    w.t.mutation(internal.whatChanged.save, {
      projectId: w.projectId,
      lease: 'late',
      changedThere: true,
      put: {
        origin: 'https://changes.example.com',
        productId: 'late-product',
        credential: seal('wc_late', w.projectId),
      },
    });
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'late', until: Date.now() - 1 } }),
  );
  await expect(save()).rejects.toThrow(/still going/);
  await w.t.run((ctx) =>
    ctx.db.patch('projects', w.projectId, {
      whatChangedLease: { id: 'late', until: Date.now() + 60_000 },
      deletingAt: Date.now(),
    }),
  );
  await expect(save()).rejects.toThrow(/No such project/);
  const project = await w.t.run((ctx) => ctx.db.get('projects', w.projectId));
  expect(linksOf(project!).map((l) => l.productId)).toEqual(['tool-product']);
});

test('a push with no default branch reads the one this installation saved for a project still here (KOB-35)', async () => {
  const w = await world();
  // The first row for the repository is a project being deleted, whose branch is no longer kept current.
  const old = await w.owner.mutation(api.projects.create, { workspaceId: w.workspaceId, name: 'Old' });
  await w.t.run(async (ctx) => {
    await ctx.db.patch('githubRepos', w.repoId, { projectId: old, defaultBranch: 'master' });
    await ctx.db.patch('projects', old, { status: 'archived', deletingAt: Date.now() });
  });
  await w.choose('pushes', await repoRow(w));
  const { default_branch: _, ...unnamed } = REPO;
  await w.send('push', { ...push('refs/heads/main', 1), repository: unnamed });
  expect(w.sent).toHaveLength(1);
});

test('a rename reaches the repository row of a project still here, past fifty being deleted (KOB-35)', async () => {
  const w = await world();
  const old = await w.owner.mutation(api.projects.create, { workspaceId: w.workspaceId, name: 'Old' });
  await w.t.run(async (ctx) => {
    await ctx.db.patch('githubRepos', w.repoId, { projectId: old });
    await ctx.db.patch('projects', old, { status: 'archived', deletingAt: Date.now() });
  });
  for (let i = 0; i < 49; i++) await repoRow(w, old);
  await w.choose('pushes', await repoRow(w));
  const trunk = { ...REPO, default_branch: 'trunk' };
  await w.send('push', { ...push('refs/heads/trunk', 1), repository: trunk });
  const { default_branch: _, ...unnamed } = trunk;
  await w.send('push', { ...push('refs/heads/trunk', 2), repository: unnamed });
  expect(w.sent).toHaveLength(2);
});

test('an edited or deleted release leaves a project being deleted alone (KOB-35)', async () => {
  const w = await world();
  const old = await w.owner.mutation(api.projects.create, { workspaceId: w.workspaceId, name: 'Old' });
  const entry = (projectId: Id<'projects'>) =>
    w.t.run((ctx) =>
      ctx.db.insert('changelogEntries', {
        workspaceId: w.workspaceId,
        projectId,
        repoId: REPO.id,
        repo: REPO.full_name,
        releaseId: 42,
        tag: 'v1.0',
        name: 'First',
        notes: '',
        url: 'https://github.com/krnl/tool/releases/v1.0',
        prerelease: false,
        publishedAt: 1,
        issueIds: [],
      }),
    );
  const live = await entry(w.projectId);
  const going = await entry(old);
  await w.t.run((ctx) => ctx.db.patch('projects', old, { status: 'archived', deletingAt: Date.now() }));
  const release = (action: string) => ({
    action,
    release: {
      id: 42,
      tag_name: 'v1.0.1',
      name: 'Renamed',
      body: 'New notes',
      html_url: 'https://github.com/krnl/tool/releases/v1.0.1',
      author: { login: 'priya' },
      prerelease: false,
      draft: false,
      published_at: '2026-10-02T00:00:00Z',
    },
  });
  await w.send('release', release('edited'));
  const tags = () =>
    w.t.run(async (ctx) => [
      (await ctx.db.get('changelogEntries', live))?.tag ?? null,
      (await ctx.db.get('changelogEntries', going))?.tag ?? null,
    ]);
  expect(await tags()).toEqual(['v1.0.1', 'v1.0']);
  await w.send('release', release('deleted'));
  expect(await tags()).toEqual([null, 'v1.0']);
});

test('a feed holds at most 100 changes for what changed?, and says so when it leaves one out', async () => {
  const w = await world();
  await w.choose('pulls');
  await w.t.run(async (ctx) => {
    const feed = (await ctx.db.query('releaseFeeds').take(1))[0];
    for (let i = 0; i < 100; i++)
      await ctx.db.insert('releaseFeedQueue', {
        workspaceId: w.workspaceId,
        projectId: w.projectId,
        feedId: feed._id,
        capture: {},
        state: i % 2 ? 'waiting' : 'stopped',
        tries: 0,
        due: Date.now() + 60 * 60_000,
      });
  });
  await w.send('pull_request', merged());
  expect(w.sent).toHaveLength(0);
  expect((await w.feeds())!.repos[0]).toMatchObject({
    waiting: 50,
    stopped: 50,
    last: { ok: false, message: expect.stringContaining('100 changes are already waiting for what changed?') },
  });
});

test('a repository sends to at most fifty products, and each of them gets every change', async () => {
  const w = await world();
  const products = Array.from({ length: 50 }, (_, i) => `product-${i}`);
  await w.t.run(async (ctx) => {
    const [link] = linksOf((await ctx.db.get('projects', w.projectId))!);
    await ctx.db.patch('projects', w.projectId, {
      whatChanged: [...products, 'one-more'].map((productId) => ({ ...link, productId })),
    });
    for (const productId of products)
      await ctx.db.insert('releaseFeeds', {
        workspaceId: w.workspaceId,
        projectId: w.projectId,
        productId,
        githubRepoId: w.repoId,
        repoId: REPO.id,
        mode: 'pulls',
        addedBy: w.ownerId,
      });
  });
  await expect(
    w.owner.mutation(api.releaseFeeds.set, {
      projectId: w.projectId,
      productId: 'one-more',
      githubRepoId: w.repoId,
      mode: 'pulls',
    }),
  ).rejects.toThrow('already sends to 50 products');
  await w.send('pull_request', merged());
  expect(w.sent.map((s) => s.productId).sort()).toEqual([...products].sort());
});

test('a try lost with the server that ran it is sent again by the sweep, and one still running is left alone', async () => {
  const w = await world();
  await w.choose('pulls');
  w.state.reply = UNREACHABLE;
  await w.send('pull_request', merged());
  const [row] = await w.queue();
  // The retry job died with its server: nothing is left to send the change but the sweep.
  w.state.reply = CAPTURED;
  const sweep = () => w.t.mutation(internal.releaseFeeds.sweep, {});
  expect(await sweep()).toBe(0); // not due yet
  await w.t.run((ctx) => ctx.db.patch('releaseFeedQueue', row._id, { due: Date.now() - 1 }));
  expect(await sweep()).toBe(1);
  await w.finish();
  expect(w.sent).toHaveLength(2);
  expect(await w.queue()).toEqual([]);

  // A try that has begun has its lease: the sweep leaves it until that runs out.
  w.state.reply = UNREACHABLE;
  await w.send('pull_request', merged({ number: 10 }));
  const [next] = await w.queue();
  await w.t.run((ctx) => ctx.db.patch('releaseFeedQueue', next._id, { due: Date.now() - 1 }));
  await w.t.mutation(internal.releaseFeeds.begin, { queueId: next._id });
  expect(await sweep()).toBe(0);
});

test('an accepted release with a lost provider reply cannot be sent again', async () => {
  const w = await world();
  await w.choose('pulls');
  w.state.loseReply = true;
  await w.send('pull_request', merged());
  const [row] = await w.queue();
  expect(row).toMatchObject({ state: 'stopped', tries: 0, sendId: expect.any(String) });
  expect((await w.feeds())!.repos[0].last).toMatchObject({ ok: false, message: expect.stringContaining('unknown') });

  w.state.loseReply = false;
  const retry = { projectId: w.projectId, productId: 'tool-product', githubRepoId: w.repoId };
  await w.tryAgain(row._id);
  expect(await w.owner.mutation(api.releaseFeeds.retry, retry)).toBe(0);
  await w.finish();
  expect(w.sent).toHaveLength(1);
  expect(await w.queue()).toEqual([row]);
});

test('a send recorded before a worker stopped is never restarted by the sweep', async () => {
  const w = await world();
  await w.choose('pulls');
  const queueId = await waiting(w);
  const sendId = await begun(w, queueId);
  await w.t.run((ctx) => ctx.db.patch('releaseFeedQueue', queueId, { due: Date.now() - 1 }));

  expect(await w.t.mutation(internal.releaseFeeds.sweep, {})).toBe(0);
  expect(await w.queue()).toMatchObject([{ state: 'stopped', sendId, tries: 0 }]);
  expect((await w.feeds())!.repos[0].last).toMatchObject({ ok: false, message: expect.stringContaining('unknown') });
  await w.tryAgain(queueId);
  await w.finish();
  expect(w.sent).toHaveLength(0);
});

test('a merged pull request carries the commit it left on the default branch, and nothing else goes to what changed?', async () => {
  const w = await world();
  await w.choose('pulls');
  await w.choose('pushes');
  await w.choose('pulls');
  await w.send('pull_request', merged({ number: 12 }));
  expect(w.sent[0].args.capture).toMatchObject({ event: 'pull', pull: { number: 12, mergeSha: 'squash12' } });
  await w.choose('off');
  await w.owner.mutation(api.github.unlinkRepo, { id: w.repoId });
  await w.finish();
  expect(w.commands.filter((c) => c !== 'products.list' && c !== 'workspace.get')).toEqual(['github.capture']);
});

test('pushes follow the default branch GitHub names in the delivery, so a rename is followed at once', async () => {
  const w = await world();
  await w.choose('pushes');
  const renamed = { ...REPO, default_branch: 'trunk' };
  await w.send('push', { ...push('refs/heads/main', 1), repository: renamed });
  expect(w.sent).toHaveLength(0);
  await w.send('push', { ...push('refs/heads/trunk', 1), repository: renamed });
  expect(w.sent).toHaveLength(1);
  expect((await w.feeds())!.repos[0].defaultBranch).toBe('trunk');
});

test('a push too big for what changed? has its messages shortened, and one as big as GitHub sends says so', async () => {
  const w = await world();
  await w.choose('pushes');
  const long = push('refs/heads/main', 100);
  for (const c of long.commits) c.message = '😀'.repeat(2500);
  await w.send('push', long);
  const capture = w.sent[0].args.capture as { commits: { sha: string; message: string }[] };
  expect(new TextEncoder().encode(JSON.stringify(capture)).length).toBeLessThanOrEqual(200 * 1024);
  expect(capture.commits).toHaveLength(100);
  for (const c of capture.commits) {
    expect(c.message.length).toBeGreaterThan(100);
    expect(c.message).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/); // no half character
  }

  await w.send('push', push('refs/heads/main', 2048));
  expect(w.sent[1].args.capture).toMatchObject({ dropped: 1948, capped: true });
  expect((w.sent[1].args.capture as { commits: unknown[] }).commits).toHaveLength(100);
  await w.send('push', push('refs/heads/main', 2047));
  expect(w.sent[2].args.capture).not.toHaveProperty('capped');
});

test('a merged change is sent once across delivery IDs and after delivery receipts expire', async () => {
  const w = await world();
  await w.choose('pulls');
  await w.send('pull_request', merged(), INSTALLATION, 'first');
  expect(w.sent).toHaveLength(1);
  await w.send('pull_request', merged(), INSTALLATION, 'second');
  await w.t.run(async (ctx) => {
    for (const row of await ctx.db.query('githubDeliveries').take(10))
      await ctx.db.patch('githubDeliveries', row._id, { at: 1 });
  });
  await w.send('pull_request', merged({ number: 10 }), INSTALLATION, 'another-pull');
  await w.send('pull_request', merged(), INSTALLATION, 'first');
  expect(w.sent.map((body) => body.args.capture.pull)).toMatchObject([{ number: 9 }, { number: 10 }]);
});
