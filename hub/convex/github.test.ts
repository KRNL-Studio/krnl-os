import { createHmac, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { digest, finishedKeys, githubSessionCookie, githubSetupCookie, hasDoneWhen, issueKeys, readState, signState, verifySignature } from './lib/github';
import { branchName } from '../shared/branchName';

const SECRET = 'webhook-secret';
const INSTALLATION = 77;
const REPO = { id: 501, full_name: 'krnl/atlas', default_branch: 'main', private: true };

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ENV = {
  GITHUB_APP_ID: '123',
  GITHUB_APP_SLUG: 'atlas-krnl',
  GITHUB_APP_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replace(/\n/g, '\\n'),
  GITHUB_WEBHOOK_SECRET: SECRET,
  GITHUB_APP_CLIENT_ID: 'client',
  GITHUB_APP_CLIENT_SECRET: 'client-secret',
};

beforeEach(() => {
  for (const [k, value] of Object.entries(ENV)) process.env[k] = value;
});
afterEach(() => {
  for (const k of Object.keys(ENV)) delete process.env[k];
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Answers GitHub API calls from a table of path → body, and records what was asked. */
function fakeGitHub(routes: Record<string, unknown>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${init?.method ?? 'GET'} ${url.pathname}${url.search}`;
    calls.push(key);
    const hit = Object.entries(routes).find(([k]) => key.startsWith(k));
    if (!hit) return new Response('{"message":"Not Found"}', { status: 404 });
    return new Response(JSON.stringify(hit[1]), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return calls;
}

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Atlas' });
  await owner.mutation(api.projects.update, { projectId, key: 'ATL' });
  const one = await owner.mutation(api.issues.create, { projectId, title: 'Webhooks' });
  const two = await owner.mutation(api.issues.create, { projectId, title: 'Changelog' });
  const ownerId = (await owner.query(api.members.list, { workspaceId: ws }))[0].member._id;
  const connect = async (automation = true) => {
    await t.run(async (ctx) => {
      await ctx.db.insert('githubInstallations', {
        workspaceId: ws,
        installationId: INSTALLATION,
        account: 'krnl',
        accountType: 'Organization',
        addedBy: ownerId,
      });
    });
    return await t.run((ctx) =>
      ctx.db.insert('githubRepos', {
        workspaceId: ws,
        projectId,
        installationId: INSTALLATION,
        repoId: REPO.id,
        fullName: REPO.full_name,
        defaultBranch: 'main',
        private: true,
        automation,
        addedBy: ownerId,
      }),
    );
  };
  let n = 0;
  const send = (event: string, payload: object, opts: { delivery?: string; secret?: string } = {}) => {
    const body = JSON.stringify({ installation: { id: INSTALLATION }, repository: REPO, ...payload });
    const sig = `sha256=${createHmac('sha256', opts.secret ?? SECRET)
      .update(body)
      .digest('hex')}`;
    return t.fetch('/api/github/webhook', {
      method: 'POST',
      body,
      headers: {
        'x-github-event': event,
        'x-github-delivery': opts.delivery ?? `d-${++n}`,
        'x-hub-signature-256': sig,
      },
    });
  };
  const issue = async (id: Id<'issues'>) => (await owner.query(api.issues.get, { issueId: id }))!.issue;
  const activity = async (id: Id<'issues'>) =>
    (await owner.query(api.issues.activity, { issueId: id, paginationOpts: { numItems: 50, cursor: null } })).page;
  return { t, owner, ws, projectId, ownerId, one: one.id, two: two.id, connect, send, issue, activity };
}

const pr = (o: {
  action: string;
  number?: number;
  title?: string;
  branch?: string;
  body?: string;
  merged?: boolean;
  state?: string;
  draft?: boolean;
  sha?: string;
  mergedAt?: string;
}) => ({
  action: o.action,
  pull_request: {
    number: o.number ?? 9,
    title: o.title ?? 'Add webhooks',
    body: o.body ?? '',
    html_url: `https://github.com/krnl/atlas/pull/${o.number ?? 9}`,
    user: { login: 'priya' },
    head: { ref: o.branch ?? 'atl-1-webhooks', sha: o.sha ?? 'aaa' },
    draft: o.draft ?? false,
    merged: o.merged ?? false,
    merged_at: o.mergedAt ?? (o.merged ? '2026-10-10T10:00:00Z' : null),
    state: o.state ?? 'open',
    updated_at: '2026-10-10T10:00:00Z',
  },
});

test('signatures, state and issue keys', () => {
  const sig = `sha256=${createHmac('sha256', 's').update('body').digest('hex')}`;
  expect(verifySignature('s', 'body', sig)).toBe(true);
  expect(verifySignature('s', 'body2', sig)).toBe(false);
  expect(verifySignature('other', 'body', sig)).toBe(false);
  expect(verifySignature('s', 'body', null)).toBe(false);
  expect(verifySignature('s', 'body', 'sha256=abc')).toBe(false);

  const state = signState('s', { w: 'w1', m: 'm1', p: 'p1', exp: 2000 });
  expect(readState('s', state, 1000)).toEqual({ w: 'w1', m: 'm1', p: 'p1', exp: 2000 });
  expect(readState('s', state, 3000)).toBeNull(); // expired
  expect(readState('t', state, 1000)).toBeNull(); // another secret
  const [body, mac] = state.split('.');
  const forged = Buffer.from(JSON.stringify({ w: 'w2', m: 'm1', p: 'p1', exp: 2000 })).toString('base64url');
  expect(readState('s', `${forged}.${mac}`, 1000)).toBeNull();
  expect(readState('s', body, 1000)).toBeNull();

  expect(issueKeys('atl-12-fix-login', 'Fixes ATL-3 and VAL-40', 'ATL-12 again')).toEqual([
    { key: 'ATL', number: 12 },
    { key: 'ATL', number: 3 },
    { key: 'VAL', number: 40 },
  ]);
  expect(issueKeys('XATLAS-1 is too long a key, ATL-0 is no issue, ATL-1234567890 neither')).toEqual([]);
});

test('which keys a pull request says it finishes (KOB-70)', () => {
  const keys = (branch: string, title: string, body = '') => [...finishedKeys(branch, title, body)].sort();
  // The branch, the start of the title, or a closing word anywhere.
  expect(keys('atl-1-webhooks', 'Add webhooks')).toEqual(['ATL-1']);
  expect(keys('main', 'ATL-1: webhooks')).toEqual(['ATL-1']);
  expect(keys('main', 'RES-104 RES-105: drop the old tables')).toEqual(['RES-104', 'RES-105']);
  expect(keys('main', '[ATL-1] and ATL-2, ATL-3 – tidy up ATL-4')).toEqual(['ATL-1', 'ATL-2', 'ATL-3']);
  expect(keys('main', 'Webhooks', 'Fixes ATL-2.\nCloses: atl-03, resolves ATL-4')).toEqual(['ATL-2', 'ATL-3', 'ATL-4']);
  expect(keys('main', 'Webhooks (fixes ATL-2)')).toEqual(['ATL-2']);
  // A key later in the title, or anywhere in the body, only links.
  expect(keys('main', 'Webhooks for ATL-1', 'ATL-2 is related. See ATL-3.')).toEqual([]);
  // "Part of" or "Refs" says it does not finish the issue, even with the key in the branch or a closing word.
  expect(keys('atl-1-webhooks', 'Part of ATL-1: the first half')).toEqual([]);
  expect(keys('atl-1-webhooks', 'Webhooks', 'Refs ATL-1')).toEqual([]);
  expect(keys('main', 'ATL-1: webhooks', 'Fixes ATL-2. Part of ATL-2 really; ref: ATL-1')).toEqual([]);
});

test('a "Done when" list is a line that starts with those words (KOB-71)', () => {
  for (const text of ['**Done when:**\n- it works', 'Context.\n\n## Done when\n- x', 'Done when: x', '> *Done when*', '__Done when__ the column is gone'])
    expect(hasDoneWhen(text), text).toBe(true);
  for (const text of [undefined, '', 'We are done when it ships.', 'See the Done when list on RES-1.', 'Undone when'])
    expect(hasDoneWhen(text), String(text)).toBe(false);
});

test('a merged pull request finishes only the issues it says it finishes; the rest stay linked (KOB-70)', async () => {
  const { owner, projectId, connect, send, issue, activity, one, two } = await world();
  await connect();
  const three = (await owner.mutation(api.issues.create, { projectId, title: 'Exports' })).id;
  const four = (await owner.mutation(api.issues.create, { projectId, title: 'Imports' })).id;
  const five = (await owner.mutation(api.issues.create, { projectId, title: 'Search' })).id;

  // A title key closes; a bare body mention only links.
  const titled = { number: 20, branch: 'feature-a', title: 'ATL-1: webhooks', body: 'ATL-2 is related.' };
  await send('pull_request', pr({ action: 'opened', ...titled }));
  expect((await issue(one)).status).toBe('in_progress');
  expect((await issue(two)).status).toBe('todo');
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', mergedAt: '2026-10-03T00:00:00Z', ...titled }));
  expect((await issue(one)).status).toBe('done');
  expect((await issue(two)).status).toBe('todo');
  expect(await owner.query(api.github.issueLinks, { issueId: two })).toMatchObject([{ number: 20, state: 'merged' }]);
  expect((await activity(two)).map((a) => a.entry.body)).toEqual([
    'linked pull request krnl/atlas#20 (merging it will not close this issue): ATL-1: webhooks',
  ]);

  // "Part of" in the title only links, though the branch names the issue.
  const part = { number: 21, branch: 'atl-3-exports', title: 'Part of ATL-3: the first half' };
  await send('pull_request', pr({ action: 'opened', ...part }));
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', mergedAt: '2026-10-03T00:00:00Z', ...part }));
  expect((await issue(three)).status).toBe('todo');
  expect((await activity(three)).map((a) => a.entry.body)).toEqual([
    'linked pull request krnl/atlas#21 (merging it will not close this issue): Part of ATL-3: the first half',
  ]);

  // "Fixes" in the body closes. A branch key closes.
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', number: 22, branch: 'tidy', title: 'Tidy up', body: 'Fixes ATL-4.', mergedAt: '2026-10-03T00:00:00Z' }));
  expect((await issue(four)).status).toBe('done');
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', number: 23, branch: 'atl-5-search', title: 'Search', mergedAt: '2026-10-03T00:00:00Z' }));
  expect((await issue(five)).status).toBe('done');
  expect((await activity(five)).map((a) => a.entry.body)).toEqual([
    'moved it from Todo to Done: pull request krnl/atlas#23 was merged',
    'linked pull request krnl/atlas#23: Search',
  ]);

  // A release lists what was finished, not what was only part of the work or mentioned.
  await send('release', {
    action: 'published',
    release: { id: 7, tag_name: 'v2', name: 'v2', body: '', html_url: 'https://github.com/krnl/atlas/releases/v2', author: { login: 'rohit' }, prerelease: false, draft: false, published_at: '2026-10-04T00:00:00Z' },
  });
  const entries = (await owner.query(api.github.changelog, { projectId, paginationOpts: { numItems: 10, cursor: null } })).page;
  expect(entries.map((e) => e.issues.map((i) => i.key).sort())).toEqual([['ATL-1', 'ATL-4', 'ATL-5']]);
});

test('a merge sends an issue with a "Done when" list to In review, not Done; by hand Done stays Done (KOB-71)', async () => {
  const { t, owner, projectId, connect, send, issue, activity, one } = await world();
  await connect();
  const listed = await owner.mutation(api.issues.create, { projectId, title: 'Drop old tables', description: 'Why.\n\n**Done when:**\n- the tables are gone' });

  // With the list: In review, naming the pull request and the list. Its creator hears.
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', number: 30, branch: 'x', title: `${listed.key}: drop them` }));
  expect((await issue(listed.id)).status).toBe('in_review');
  expect((await activity(listed.id))[0].entry.body).toBe(
    'moved it from Todo to In review: pull request krnl/atlas#30 was merged; confirm its Done when list, then mark it Done',
  );
  const notices = await t.run((ctx) => ctx.db.query('notifications').take(50));
  expect(notices.map((n) => n.preview)).toContain('In review on GitHub: pull request krnl/atlas#30 was merged; confirm its Done when list, then mark it Done');

  // A second merge naming it, while it is in review, says so again and leaves it there.
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', number: 31, branch: 'y', title: `${listed.key}: the rest` }));
  expect((await issue(listed.id)).status).toBe('in_review');
  expect((await activity(listed.id))[0].entry.body).toBe('pull request krnl/atlas#31 was merged; confirm its Done when list, then mark it Done');

  // Without the list: Done, as before.
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed' }));
  expect((await issue(one)).status).toBe('done');

  // Done by hand is unchanged.
  await owner.mutation(api.issues.update, { issueId: listed.id, status: 'done' });
  expect((await issue(listed.id)).status).toBe('done');
});

test('a pull request on the suggested branch links its issue though the title and body forget the key', async () => {
  const { owner, projectId, connect, send, issue, one, two } = await world();
  await connect();
  // A title with things in it that look like other issue keys, which the branch must not carry over.
  const made = await owner.mutation(api.issues.create, { projectId, title: 'Support 3D models in the v2-3 importer, top 10 first' });
  const branch = branchName(made.key, 'Support 3D models in the v2-3 importer, top 10 first');
  expect(branch).toBe('atl-3-support-models-v2-importer');
  await send('pull_request', pr({ action: 'opened', number: 12, branch, title: 'Add importer support', body: 'No key here.' }));
  expect((await issue(made.id)).status).toBe('in_progress');
  expect((await issue(one)).status).toBe('todo');
  expect((await issue(two)).status).toBe('todo');
  expect(await owner.query(api.github.issueLinks, { issueId: made.id })).toMatchObject([{ kind: 'pull', number: 12, branch }]);
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toEqual([]);
  expect(await owner.query(api.github.issueLinks, { issueId: two })).toEqual([]);
});

test('payloads Atlas does not use are ignored', () => {
  expect(digest('star', { installation: { id: 1 }, repository: REPO })).toBeNull();
  expect(digest('pull_request', { repository: REPO, ...pr({ action: 'opened' }) })).toBeNull(); // no installation
  expect(digest('push', { installation: { id: 1 }, repository: REPO, ref: 'refs/tags/v1', commits: [] })).toBeNull();
  expect(
    digest('release', { installation: { id: 1 }, repository: REPO, action: 'created', release: { id: 1 } }),
  ).toBeNull();
});

test('a webhook with a bad signature, or with GitHub not set up, does nothing', async () => {
  const { connect, send, issue, one } = await world();
  await connect();
  expect((await send('pull_request', pr({ action: 'opened' }), { secret: 'wrong' })).status).toBe(401);
  delete process.env.GITHUB_WEBHOOK_SECRET;
  expect((await send('pull_request', pr({ action: 'opened' }))).status).toBe(503);
  expect((await issue(one)).status).toBe('todo');
});

test('a pull request naming an issue links it, moves it forward, and never back', async () => {
  const { t, owner, connect, send, issue, activity, one, two } = await world();
  await connect();
  expect((await send('ping', {})).status).toBe(200);

  // Opened, naming ATL-1 in its branch: linked, and moved to In progress, by GitHub.
  expect((await send('pull_request', pr({ action: 'opened' }))).status).toBe(200);
  expect((await issue(one)).status).toBe('in_progress');
  expect((await issue(two)).status).toBe('todo');
  const links = await owner.query(api.github.issueLinks, { issueId: one });
  expect(links).toMatchObject([{ kind: 'pull', number: 9, state: 'open', branch: 'atl-1-webhooks', author: 'priya' }]);
  const moves = (await activity(one)).map((a) => [a.entry.body, a.author, a.entry.github?.login]);
  expect(moves).toEqual([
    ['moved it from Todo to In progress: pull request krnl/atlas#9 was opened', undefined, 'priya'],
    ['linked pull request krnl/atlas#9: Add webhooks', undefined, 'priya'],
  ]);

  // The same delivery again changes nothing.
  await send('pull_request', pr({ action: 'opened' }), { delivery: 'again' });
  await send('pull_request', pr({ action: 'opened' }), { delivery: 'again' });
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toHaveLength(1);

  // Someone moves it back to Todo by hand. A new commit on the pull request leaves it there.
  await owner.mutation(api.issues.update, { issueId: one, status: 'todo' });
  await send('pull_request', pr({ action: 'synchronize', sha: 'bbb' }));
  expect((await issue(one)).status).toBe('todo');

  // Merged: Done. The creator hears about it.
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', sha: 'bbb' }));
  expect((await issue(one)).status).toBe('done');
  expect((await owner.query(api.github.issueLinks, { issueId: one }))[0].state).toBe('merged');

  // Reopened by a person after the merge: a later event does not close it again.
  await owner.mutation(api.issues.update, { issueId: one, status: 'in_review' });
  await send('pull_request', pr({ action: 'edited', merged: true, state: 'closed', sha: 'bbb' }));
  expect((await issue(one)).status).toBe('in_review');

  // A closed, unmerged pull request moves nothing.
  await send('pull_request', pr({ action: 'opened', number: 10, branch: 'x', title: 'ATL-2: try a changelog' }));
  expect((await issue(two)).status).toBe('in_progress');
  await owner.mutation(api.issues.update, { issueId: two, status: 'todo' });
  await send('pull_request', pr({ action: 'closed', number: 10, branch: 'x', title: 'ATL-2: try a changelog', state: 'closed' }));
  expect((await issue(two)).status).toBe('todo');
  expect(await t.run((ctx) => ctx.db.query('githubDeliveries').take(100))).toHaveLength(7); // the ping is not kept
});

test('keys link only in projects the repository is connected to, and drafts wait', async () => {
  const { owner, ws, connect, send, issue, one } = await world();
  // Not connected yet: nothing happens.
  await send('pull_request', pr({ action: 'opened' }));
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toEqual([]);

  await connect();
  // Another project with its own issue 1, not connected to this repository.
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  await owner.mutation(api.projects.update, { projectId: other, key: 'VAL' });
  const val1 = await owner.mutation(api.issues.create, { projectId: other, title: 'Elsewhere' });
  await send(
    'pull_request',
    pr({ action: 'opened', number: 11, title: 'VAL-1 and ATL-1', draft: true, branch: 'feature' }),
  );
  expect(await owner.query(api.github.issueLinks, { issueId: val1.id })).toEqual([]);
  expect((await owner.query(api.github.issueLinks, { issueId: one }))[0].state).toBe('draft');
  expect((await issue(one)).status).toBe('todo');
  await send(
    'pull_request',
    pr({ action: 'ready_for_review', number: 11, title: 'VAL-1 and ATL-1', branch: 'feature' }),
  );
  expect((await issue(one)).status).toBe('in_progress');
});

test('with automation off, pull requests link but move nothing', async () => {
  const { owner, connect, send, issue, one } = await world();
  const repoLink = await connect();
  await owner.mutation(api.github.setAutomation, { id: repoLink, automation: false });
  await send('pull_request', pr({ action: 'opened' }));
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed' }));
  expect((await issue(one)).status).toBe('todo');
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toHaveLength(1);
});

test('commits link once, checks report on pull requests', async () => {
  const { owner, connect, send, one, two } = await world();
  await connect();
  const commits = [
    {
      id: 'c1',
      message: 'ATL-2: draft the changelog\n\nlonger text',
      url: 'https://github.com/krnl/atlas/commit/c1',
      author: { username: 'priya' },
      timestamp: '2026-10-10T09:00:00Z',
    },
    {
      id: 'c2',
      message: 'tidy',
      url: 'https://github.com/krnl/atlas/commit/c2',
      author: { name: 'Rohit' },
      timestamp: '2026-10-10T09:01:00Z',
    },
  ];
  await send('push', { ref: 'refs/heads/main', commits });
  await send('push', { ref: 'refs/heads/release', commits }); // the same commits on another branch
  expect(await owner.query(api.github.issueLinks, { issueId: two })).toMatchObject([
    { kind: 'commit', sha: 'c1', title: 'ATL-2: draft the changelog', author: 'priya' },
  ]);
  // Every commit on a branch named for an issue links to it.
  await send('push', { ref: 'refs/heads/atl-1-webhooks', commits: commits.slice(1) });
  expect((await owner.query(api.github.issueLinks, { issueId: one })).map((l) => l.sha)).toEqual(['c2']);

  await send('pull_request', pr({ action: 'opened' }));
  const suite = (status: string, conclusion: string | null, sha = 'aaa') => ({
    action: status === 'completed' ? 'completed' : 'requested',
    check_suite: { head_sha: sha, status, conclusion, pull_requests: [{ number: 9 }] },
  });
  const checks = async () =>
    (await owner.query(api.github.issueLinks, { issueId: one })).find((l) => l.kind === 'pull')!.checks;
  await send('check_suite', suite('queued', null));
  expect(await checks()).toBe('pending');
  await send('check_suite', suite('completed', 'success'));
  expect(await checks()).toBe('success');
  await send('check_suite', suite('completed', 'failure'));
  await send('check_suite', suite('completed', 'success'));
  expect(await checks()).toBe('failure'); // one failing suite fails the commit
  await send('check_suite', suite('completed', 'success', 'old')); // for another commit
  expect(await checks()).toBe('failure');
  await send('pull_request', pr({ action: 'synchronize', sha: 'ccc' }));
  expect(await checks()).toBeUndefined();
});

test('a release becomes a changelog entry with the issues merged since the last one', async () => {
  const { owner, connect, send, projectId, one, two } = await world();
  await connect();
  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', mergedAt: '2026-10-01T00:00:00Z' }));
  await send('push', {
    ref: 'refs/heads/main',
    commits: [{ id: 'c9', message: 'ATL-2 wip', url: 'u', timestamp: '2026-10-01T00:00:00Z' }],
  });
  const release = (id: number, tag: string, at: string, action = 'published') => ({
    action,
    release: {
      id,
      tag_name: tag,
      name: '',
      body: `Notes for ${tag}`,
      html_url: `https://github.com/krnl/atlas/releases/${tag}`,
      author: { login: 'rohit' },
      prerelease: false,
      draft: false,
      published_at: at,
    },
  });
  await send('release', release(1, 'v1.0', '2026-10-02T00:00:00Z'));
  await send(
    'pull_request',
    pr({
      action: 'closed',
      number: 12,
      title: 'ATL-2 changelog',
      branch: 'b',
      merged: true,
      state: 'closed',
      mergedAt: '2026-10-05T00:00:00Z',
    }),
  );
  await send('release', release(2, 'v1.1', '2026-10-06T00:00:00Z'));
  await send('release', release(2, 'v1.1', '2026-10-06T00:00:00Z'), { delivery: 'redelivered-under-a-new-id' });

  const page = async () =>
    (await owner.query(api.github.changelog, { projectId, paginationOpts: { numItems: 10, cursor: null } })).page;
  expect((await page()).map((e) => [e.tag, e.name, e.issues.map((i) => i.key)])).toEqual([
    ['v1.1', 'v1.1', ['ATL-2']],
    ['v1.0', 'v1.0', ['ATL-1']],
  ]);
  expect((await owner.query(api.issues.get, { issueId: one }))!.issue.status).toBe('done');
  expect((await owner.query(api.issues.get, { issueId: two }))!.issue.status).toBe('done');

  await send('release', {
    ...release(2, 'v1.1', '2026-10-06T00:00:00Z', 'edited'),
    release: { ...release(2, 'v1.1', '').release, name: 'Changelog', body: 'New notes' },
  });
  expect((await page())[0]).toMatchObject({ name: 'Changelog', notes: 'New notes' });
  await send('release', release(1, 'v1.0', '2026-10-02T00:00:00Z', 'deleted'));
  expect((await page()).map((e) => e.tag)).toEqual(['v1.1']);

  const revised = release(2, 'v1.1', '2026-10-06T00:00:00Z', 'edited');
  revised.release.body = 'Corrected notes';
  await send('release', revised);
  await send('release', {
    ...release(2, 'v1.1', '2026-10-06T00:00:00Z', 'edited'),
    release: { ...release(2, 'v1.1', '').release, name: 'Changelog', body: 'New notes' },
  }, { delivery: 'late-edit-another-id' });
  expect((await page())[0].notes).toBe('Corrected notes');
  await send('release', {
    ...release(2, 'v1.1', '2026-10-06T00:00:00Z', 'edited'),
    release: { ...release(2, 'v1.1', '').release, name: 'Changelog', body: 'New notes' },
    changes: { body: { from: 'Corrected notes' } },
  }, { delivery: 'intentional-edit-back' });
  expect((await page())[0].notes).toBe('New notes');
  await send('release', release(1, 'v1.0', '2026-10-02T00:00:00Z'), { delivery: 'late-publish-another-id' });
  expect((await page()).map((e) => e.tag)).toEqual(['v1.1']);
});

test('uninstalling, or taking a repository away, disconnects it', async () => {
  const { t, owner, connect, send, projectId } = await world();
  await connect();
  await send('installation', { action: 'suspend' });
  expect((await owner.query(api.github.forProject, { projectId }))!.installations[0].suspended).toBe(true);
  await send('installation_repositories', { action: 'removed', repositories_removed: [{ id: REPO.id }] });
  expect((await owner.query(api.github.forProject, { projectId }))!.repos).toEqual([]);
  await send('installation', { action: 'deleted' });
  expect(await t.run((ctx) => ctx.db.query('githubInstallations').take(10))).toEqual([]);
});

test('connecting: only an admin, and only an installation GitHub says is theirs', async () => {
  const { t, owner, ws, projectId, ownerId } = await world();
  const url = await owner.mutation(api.github.connectUrl, { projectId });
  expect(url).toMatch(/^https:\/\/github\.com\/apps\/atlas-krnl\/installations\/new\?state=/);
  const state = new URL(url).searchParams.get('state')!;
  expect(readState(SECRET, state)).toMatchObject({ w: ws, m: ownerId, p: projectId });

  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  await expect(priya.mutation(api.github.connectUrl, { projectId })).rejects.toThrow(/owner or admin/);

  vi.stubEnv('WORKOS_API_KEY', 'test-key');
  vi.stubEnv('WORKOS_CLIENT_ID', 'test-client');
  const session = { user: 'Rohit', sid: 'test-session' };
  const attach = (proof: string) => `${proof}; ${githubSessionCookie(session, 3600).split(';')[0]}`;
  const bound = githubSetupCookie(url, session, true)!;
  expect(bound).toContain('Path=/api/github/setup; Max-Age=3600; HttpOnly; SameSite=Lax; Secure');
  const cookie = attach(bound.split(';')[0]);
  const setupAt = (id: number, s = state, proof = cookie) =>
    t.fetch(`/api/github/setup?installation_id=${id}&setup_action=install&code=abc&state=${encodeURIComponent(s)}`, { headers: proof ? { cookie: proof } : {} });
  const calls = fakeGitHub({
    'POST /login/oauth/access_token': { access_token: 'user-token' },
    'GET /user_management/users/Rohit/sessions': { data: [{ id: session.sid, status: 'active' }] },
    'GET /user/installations': {
      installations: [{ id: INSTALLATION, account: { login: 'krnl', type: 'Organization' } }],
    },
  });
  expect((await setupAt(INSTALLATION, state, '')).headers.get('location')).toBe('/');
  const secondUrl = await owner.mutation(api.github.connectUrl, { projectId });
  expect(secondUrl).not.toBe(url);
  expect((await setupAt(INSTALLATION, state, attach(githubSetupCookie(secondUrl, session, true)!.split(';')[0]))).headers.get('location')).toBe('/');
  expect(calls).toHaveLength(0);
  // Someone else's installation: refused.
  const refused = await setupAt(999);
  expect(refused.headers.get('location')).toBe(`/w/${ws}/p/${projectId}/changelog?github=not-yours`);
  // A forged state: sent home.
  expect((await setupAt(INSTALLATION, state.replace(/^./, 'x'))).headers.get('location')).toBe('/');
  const ok = await setupAt(INSTALLATION);
  expect(ok.status).toBe(302);
  expect(ok.headers.get('location')).toBe(`/w/${ws}/p/${projectId}/changelog?github=connected`);
  expect(calls).toContain('POST /login/oauth/access_token');
  expect((await owner.query(api.github.forProject, { projectId }))!.installations).toEqual([
    { installationId: INSTALLATION, account: 'krnl', accountType: 'Organization', suspended: false },
  ]);
  // Priya cannot see installations, but can see which repositories are connected.
  expect(await priya.query(api.github.forProject, { projectId })).toMatchObject({
    canManage: false,
    installations: [],
  });

  // The same installation for another workspace is refused.
  const other = await owner.mutation(api.workspaces.create, { name: 'Other' });
  const otherProject = await owner.mutation(api.projects.create, { workspaceId: other, name: 'Other' });
  const otherUrl = await owner.mutation(api.github.connectUrl, { projectId: otherProject });
  const taken = await setupAt(INSTALLATION, new URL(otherUrl).searchParams.get('state')!, attach(githubSetupCookie(otherUrl, session, true)!.split(';')[0]));
  expect(taken.headers.get('location')).toBe(`/w/${other}/p/${otherProject}/changelog?github=taken`);
});

test('picking repositories and importing their open issues', async () => {
  const { t, owner, ws, projectId, ownerId } = await world();
  await t.run((ctx) =>
    ctx.db.insert('githubInstallations', {
      workspaceId: ws,
      installationId: INSTALLATION,
      account: 'krnl',
      accountType: 'Organization',
      addedBy: ownerId,
    }),
  );
  fakeGitHub({
    [`POST /app/installations/${INSTALLATION}/access_tokens`]: { token: 'inst-token' },
    'GET /installation/repositories': { repositories: [REPO, { ...REPO, id: 502, full_name: 'krnl/site' }] },
    [`GET /repositories/${REPO.id}`]: REPO,
    'GET /repos/krnl/atlas/issues?state=open&sort=created&direction=asc&per_page=100&page=1': [
      {
        number: 3,
        title: 'Crash on start',
        body: 'Steps…',
        html_url: 'https://github.com/krnl/atlas/issues/3',
        user: { login: 'priya' },
        labels: [{ name: 'Bug' }, 'p1'],
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        number: 4,
        title: 'A pull request',
        html_url: 'x',
        labels: [],
        created_at: '2026-01-02T00:00:00Z',
        pull_request: {},
      },
    ],
  });
  const repos = await owner.action(api.github.availableRepos, { projectId });
  expect(repos.map((r: { fullName: string; linked: boolean }) => [r.fullName, r.linked])).toEqual([
    ['krnl/atlas', false],
    ['krnl/site', false],
  ]);
  const id = await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id });
  expect(await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id })).toBe(
    id,
  );
  await expect(owner.action(api.github.linkRepo, { projectId, installationId: 5, repoId: REPO.id })).rejects.toThrow(
    /not connected/,
  );
  // A repository the installation cannot see: GitHub says 404.
  await expect(
    owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: 999 }),
  ).rejects.toThrow(/404/);

  expect(await owner.action(api.github.importIssues, { id })).toEqual({ created: 1, skipped: 0, more: false });
  expect(await owner.action(api.github.importIssues, { id })).toEqual({ created: 0, skipped: 1, more: false });
  const list = await owner.query(api.issues.list, { projectId });
  const imported = list!.rows.find((r) => r.issue.title === 'Crash on start')!.issue;
  expect(imported.labels).toEqual(['bug', 'p1']);
  expect(imported.description).toContain(
    'Imported from [krnl/atlas#3](https://github.com/krnl/atlas/issues/3) (opened by priya).',
  );
  expect(imported.createdAt).toBe(Date.parse('2026-01-01T00:00:00Z'));
  expect(await owner.query(api.github.issueLinks, { issueId: imported._id })).toMatchObject([
    { kind: 'issue', number: 3 },
  ]);
});

test('linked work is shown only to those who can see the issue', async () => {
  const { t, connect, send, one } = await world();
  await connect();
  await send('pull_request', pr({ action: 'opened' }));
  const stranger = await signIn(t, 'Stranger');
  expect(await stranger.query(api.github.issueLinks, { issueId: one })).toEqual([]);
  expect(await t.run((ctx) => ctx.db.query('githubLinks').take(10))).toHaveLength(1);
});

test("agents see where a project's code is, and what is linked to an issue", async () => {
  const { t, owner, ws, connect, send } = await world();
  await connect();
  await send('pull_request', pr({ action: 'opened' }));
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const tokenHash = await sha256(key);
  const agent = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'codex@mac', action, args }) as Promise<any>;
  expect((await agent('projects')).find((p: { key: string }) => p.key === 'ATL').repos).toEqual([
    { repo: 'krnl/atlas', url: 'https://github.com/krnl/atlas', default_branch: 'main' },
  ]);
  const issue = await agent('issue', { id: 'ATL-1' });
  expect(issue.github).toEqual([
    {
      kind: 'pull_request',
      ref: 'krnl/atlas#9',
      title: 'Add webhooks',
      url: 'https://github.com/krnl/atlas/pull/9',
      state: 'open',
      branch: 'atl-1-webhooks',
      author: 'priya',
    },
  ]);
  expect(issue.activity.map((a: { by: string }) => a.by)).toEqual(['priya on GitHub', 'priya on GitHub']);
  // An issue with nothing linked yet still says where its project's code is.
  expect(await agent('issue', { id: 'ATL-2' })).toMatchObject({ repos: [{ repo: 'krnl/atlas' }], github: [] });
  // A project with nothing connected says nothing about GitHub.
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  await owner.mutation(api.issues.create, { projectId: vale, title: 'Quiet' });
  expect(await agent('issue', { id: 'VAL-1' })).not.toHaveProperty('github');
});

/* KOB-128: a project whose merges move nothing says so. */

test('a pull request in an installed repository no project is connected to shows on the project it names', async () => {
  const { t, owner, ws, projectId, ownerId, send, issue, one } = await world();
  // The App is installed, but no repository is connected to Atlas.
  await t.run((ctx) =>
    ctx.db.insert('githubInstallations', {
      workspaceId: ws,
      installationId: INSTALLATION,
      account: 'krnl',
      accountType: 'Organization',
      addedBy: ownerId,
    }),
  );
  const before = (await owner.query(api.github.forProject, { projectId }))!;
  expect(before).toMatchObject({ repos: [], installed: true, noRepository: false, strays: [] });

  // A key no project has, or an issue that doesn't exist, shows nothing.
  await send('pull_request', pr({ action: 'opened', number: 186, title: 'UTF-8 names', branch: 'utf-8' }));
  await send('pull_request', pr({ action: 'opened', number: 186, title: 'ATL-99: nothing', branch: 'x' }));
  expect((await owner.query(api.github.forProject, { projectId }))!.strays).toEqual([]);

  await send('pull_request', pr({ action: 'closed', merged: true, state: 'closed', number: 187, title: 'ATL-1: Webhooks' }));
  const strays = (await owner.query(api.github.forProject, { projectId }))!.strays;
  expect(strays).toMatchObject([
    { installationId: INSTALLATION, repoId: REPO.id, repo: 'krnl/atlas', number: 187, key: 'ATL-1', url: 'https://github.com/krnl/atlas/pull/187' },
  ]);
  // Nothing moved or linked: the repository is not connected.
  expect((await issue(one)).status).toBe('todo');
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toEqual([]);
  // A later one replaces it: one line per repository.
  await send('pull_request', pr({ action: 'opened', number: 190, title: 'Tidy', body: 'Fixes ATL-2', branch: 'tidy' }));
  expect((await owner.query(api.github.forProject, { projectId }))!.strays).toMatchObject([{ number: 190, key: 'ATL-2' }]);

  // Only those who can connect a repository see them.
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  expect(await priya.query(api.github.forProject, { projectId })).toMatchObject({ installed: true, strays: [] });
  await expect(priya.mutation(api.github.dismissStray, { id: strays[0]._id })).rejects.toThrow(/owner or admin/);

  // Dismissed, it stays hidden, though later pull requests keep it current.
  await owner.mutation(api.github.dismissStray, { id: strays[0]._id });
  await send('pull_request', pr({ action: 'opened', number: 191, title: 'ATL-1 again' }));
  expect((await owner.query(api.github.forProject, { projectId }))!.strays).toEqual([]);
});

test('connecting the repository clears the line, and what merged before waits for a person', async () => {
  const { t, owner, ws, projectId, ownerId, send, issue, activity, one, two } = await world();
  await t.run((ctx) =>
    ctx.db.insert('githubInstallations', {
      workspaceId: ws,
      installationId: INSTALLATION,
      account: 'krnl',
      accountType: 'Organization',
      addedBy: ownerId,
    }),
  );
  await send('pull_request', pr({ action: 'opened', number: 187, title: 'ATL-1: Webhooks' }));
  const three = await owner.mutation(api.issues.create, {
    projectId,
    title: 'Releases',
    description: 'Done when:\n- a release lists its issues',
  });
  const four = await owner.mutation(api.issues.create, { projectId, title: 'Already finished' });
  await owner.mutation(api.issues.update, { issueId: four.id, status: 'done' });
  const now = Date.now();
  const day = 24 * 60 * 60_000;
  const closed = (o: { number: number; title: string; body?: string; branch?: string; merged?: number | null; updated?: number }) => ({
    number: o.number,
    title: o.title,
    body: o.body ?? null,
    html_url: `https://github.com/krnl/atlas/pull/${o.number}`,
    user: { login: 'priya' },
    head: { ref: o.branch ?? 'main-work' },
    merged_at: o.merged === null ? null : new Date(o.merged ?? now - day).toISOString(),
    updated_at: new Date(o.updated ?? o.merged ?? now - day).toISOString(),
  });
  const calls = fakeGitHub({
    [`POST /app/installations/${INSTALLATION}/access_tokens`]: { token: 'inst-token' },
    [`GET /repositories/${REPO.id}`]: REPO,
    'GET /repos/krnl/atlas/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1': [
      closed({ number: 187, title: 'ATL-1: Webhooks' }),
      closed({ number: 188, title: 'Part of ATL-2' }), // only part of it: no proposal
      closed({ number: 189, title: 'Tidy', body: 'Fixes ATL-3', merged: now - 2 * day }),
      closed({ number: 192, title: 'ATL-4: finished already' }),
      closed({ number: 193, title: 'ATL-2: closed without merging', merged: null }),
      closed({ number: 150, title: 'ATL-2: long ago', merged: now - 40 * day }),
    ],
  });
  const repoId = await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id });
  expect(calls.filter((c) => c.includes('/pulls'))).toHaveLength(1);
  // Connecting clears the line, and asks GitHub only once.
  expect((await owner.query(api.github.forProject, { projectId }))!.strays).toEqual([]);
  await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id });
  expect(calls.filter((c) => c.includes('/pulls'))).toHaveLength(1);

  const found = (await owner.query(api.github.proposals, { projectId }))!;
  expect(found.canAccept).toBe(true);
  expect(found.rows.map((r) => [r.key, r.number, r.status, r.to])).toEqual([
    ['ATL-1', 187, 'todo', 'done'],
    ['ATL-3', 189, 'todo', 'in_review'],
  ]);
  // Proposals never move anything by themselves.
  expect((await issue(one)).status).toBe('todo');
  expect((await issue(three.id)).status).toBe('todo');
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toEqual([]);

  // Someone who can only view issues sees them, but cannot accept them.
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const priyaId = (await owner.query(api.members.list, { workspaceId: ws })).find((m) => m.member.name === 'Priya')!.member._id;
  await owner.mutation(api.members.setAccess, {
    memberId: priyaId,
    perms: { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' },
  });
  const seen = (await priya.query(api.github.proposals, { projectId }))!;
  expect(seen).toMatchObject({ canAccept: false, rows: [{ key: 'ATL-1' }, { key: 'ATL-3' }] });
  await expect(priya.mutation(api.github.acceptProposals, { ids: [seen.rows[0]._id] })).rejects.toThrow(/edit access/);
  await expect(priya.mutation(api.github.dismissProposals, { ids: [seen.rows[0]._id] })).rejects.toThrow(/edit access/);

  // Accepting links the pull request and moves the issue as the merge would have.
  expect(await owner.mutation(api.github.acceptProposals, { ids: [found.rows[0]._id] })).toBe(1);
  expect((await issue(one)).status).toBe('done');
  expect(await owner.query(api.github.issueLinks, { issueId: one })).toMatchObject([
    { kind: 'pull', number: 187, state: 'merged' },
  ]);
  expect((await activity(one)).map((a) => a.entry.body)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^moved it from Todo to Done: pull request krnl\/atlas#187 was merged before the repository was connected; Rohit accepted it/),
    ]),
  );
  // Dismissing drops it and moves nothing.
  expect(await owner.mutation(api.github.dismissProposals, { ids: [found.rows[1]._id] })).toBe(1);
  expect((await issue(three.id)).status).toBe('todo');
  expect((await owner.query(api.github.proposals, { projectId }))!.rows).toEqual([]);
  // Connected again later: the accepted one is linked now, so only the dismissed one comes back.
  await owner.mutation(api.github.unlinkRepo, { id: repoId });
  await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id });
  expect((await owner.query(api.github.proposals, { projectId }))!.rows.map((r) => r.key)).toEqual(['ATL-3']);
  expect(two).toBeTruthy();
});

test('accepting a pull request for an issue with a Done when list sends it to In review', async () => {
  const { t, owner, ws, projectId, ownerId } = await world();
  await t.run((ctx) =>
    ctx.db.insert('githubInstallations', {
      workspaceId: ws,
      installationId: INSTALLATION,
      account: 'krnl',
      accountType: 'Organization',
      addedBy: ownerId,
    }),
  );
  const three = await owner.mutation(api.issues.create, {
    projectId,
    title: 'Releases',
    description: 'Done when:\n- a release lists its issues',
  });
  fakeGitHub({
    [`POST /app/installations/${INSTALLATION}/access_tokens`]: { token: 'inst-token' },
    [`GET /repositories/${REPO.id}`]: REPO,
    'GET /repos/krnl/atlas/pulls': [
      {
        number: 189,
        title: 'ATL-3: releases',
        body: null,
        html_url: 'https://github.com/krnl/atlas/pull/189',
        user: null,
        head: { ref: 'x' },
        merged_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ],
  });
  await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id });
  const [row] = (await owner.query(api.github.proposals, { projectId }))!.rows;
  expect(row).toMatchObject({ key: 'ATL-3', to: 'in_review' });
  await owner.mutation(api.github.acceptProposals, { ids: [row._id] });
  expect((await owner.query(api.issues.get, { issueId: three.id }))!.issue.status).toBe('in_review');
});

test('GitHub failing while reading what merged still connects the repository', async () => {
  const { t, owner, ws, projectId, ownerId } = await world();
  await t.run((ctx) =>
    ctx.db.insert('githubInstallations', {
      workspaceId: ws,
      installationId: INSTALLATION,
      account: 'krnl',
      accountType: 'Organization',
      addedBy: ownerId,
    }),
  );
  fakeGitHub({
    [`POST /app/installations/${INSTALLATION}/access_tokens`]: { token: 'inst-token' },
    [`GET /repositories/${REPO.id}`]: REPO,
  });
  const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await owner.action(api.github.linkRepo, { projectId, installationId: INSTALLATION, repoId: REPO.id });
  quiet.mockRestore();
  expect((await owner.query(api.github.forProject, { projectId }))!.repos).toHaveLength(1);
  expect((await owner.query(api.github.proposals, { projectId }))!.rows).toEqual([]);
});

test('an owner or admin can say a project has no code', async () => {
  const { t, owner, ws, projectId } = await world();
  await owner.mutation(api.github.setNoRepository, { projectId, noRepository: true });
  expect((await owner.query(api.github.forProject, { projectId }))!.noRepository).toBe(true);
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  await expect(priya.mutation(api.github.setNoRepository, { projectId, noRepository: false })).rejects.toThrow(/owner or admin/);
  await owner.mutation(api.github.setNoRepository, { projectId, noRepository: false });
  expect((await owner.query(api.github.forProject, { projectId }))!.noRepository).toBe(false);
});

test('an agent connects a repository by its name, imports its issues and settles what merged before, as its device owner (KOB-140)', async () => {
  const { t, owner, ws, projectId, ownerId, one, issue } = await world();
  await t.run((ctx) =>
    ctx.db.insert('githubInstallations', { workspaceId: ws, installationId: INSTALLATION, account: 'krnl', accountType: 'Organization', addedBy: ownerId }),
  );
  const merged = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
  fakeGitHub({
    [`POST /app/installations/${INSTALLATION}/access_tokens`]: { token: 'inst-token' },
    'GET /installation/repositories': { repositories: [REPO, { ...REPO, id: 502, full_name: 'krnl/site', private: false }] },
    [`GET /repositories/${REPO.id}`]: REPO,
    'GET /repos/krnl/atlas/pulls?state=closed': [
      { number: 187, title: 'ATL-1: Webhooks', body: null, html_url: 'https://github.com/krnl/atlas/pull/187', user: { login: 'priya' }, head: { ref: 'work' }, merged_at: merged, updated_at: merged },
    ],
    'GET /repos/krnl/atlas/issues?state=open': [
      { number: 3, title: 'Crash on start', body: '', html_url: 'https://github.com/krnl/atlas/issues/3', user: { login: 'priya' }, labels: [], created_at: merged },
    ],
  });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'MacBook' });
  const call = async (action: string, args: object = {}) =>
    (await (
      await t.fetch('/api/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'codex@mac', action, args }),
      })
    ).json()) as { result?: any; error?: { message: string } };
  await call('checkin');

  expect((await call('github_repos', { project: 'Atlas' })).result).toEqual([
    { repo: 'krnl/atlas', account: 'krnl', private: true, connected: false },
    { repo: 'krnl/site', account: 'krnl', private: false, connected: false },
  ]);
  expect((await call('github_link', { project: 'Atlas', repo: 'krnl/nowhere' })).error?.message).toMatch(/cannot reach krnl\/nowhere/);
  expect((await call('github_link', { project: 'Atlas', repo: 'KRNL/Atlas' })).result).toEqual({ repo: 'krnl/atlas', connected: true });
  expect((await call('github_status', { project: 'ATL' })).result).toMatchObject({
    canManage: true,
    repos: [{ repo: 'krnl/atlas', automation: true }],
    accounts: [{ account: 'krnl', type: 'Organization', suspended: false }],
  });

  // What merged before connecting comes back as a proposal, and accepting it moves the issue as the merge would have.
  const { proposals } = (await call('github_proposals', { project: 'Atlas' })).result;
  expect(proposals).toMatchObject([{ pull: 'krnl/atlas#187', issue: 'ATL-1', accepting: 'done' }]);
  expect((await call('github_proposals_decide', { project: 'Atlas', accept: [proposals[0].id], dismiss: [proposals[0].id] })).error?.message).toMatch(/accepted and dismissed at once/);
  expect((await call('github_proposals_decide', { project: 'Atlas', accept: [proposals[0].id] })).result).toEqual({ accepted: 1, dismissed: 0 });
  expect((await issue(one)).status).toBe('done');

  expect((await call('github_import_issues', { project: 'Atlas', repo: 'krnl/atlas' })).result).toEqual({ created: 1, skipped: 0, more: false });
  expect((await call('github_import_issues', { project: 'Atlas', repo: 'krnl/site' })).error?.message).toMatch(/krnl\/site is not connected to this project. Connected: krnl\/atlas/);

  expect((await call('github_automation', { project: 'Atlas', repo: 'krnl/atlas', automation: false })).result).toEqual({ repo: 'krnl/atlas', automation: false });
  expect((await call('github_no_repository', { project: 'Atlas', no_repository: true })).result).toEqual({ project: 'Atlas', noRepository: true });
  expect(await owner.query(api.github.forProject, { projectId })).toMatchObject({ noRepository: true, repos: [{ fullName: 'krnl/atlas', automation: false }] });
  expect((await call('github_unlink', { project: 'Atlas', repo: 'krnl/atlas' })).result).toEqual({ ok: true, repo: 'krnl/atlas', connected: false });
  expect((await owner.query(api.github.forProject, { projectId }))!.repos).toEqual([]);
});

test('moving an imported issue keeps its source project and does not consume the destination import', async () => {
  const { t, owner, ws, projectId, connect } = await world();
  const from = await connect();
  const destination = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Destination' });
  const to = await t.run(async (ctx) => {
    const repo = (await ctx.db.get('githubRepos', from))!;
    return ctx.db.insert('githubRepos', {
      workspaceId: ws,
      projectId: destination,
      installationId: repo.installationId,
      repoId: repo.repoId,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      private: repo.private,
      automation: repo.automation,
      addedBy: repo.addedBy,
    });
  });
  const issues = [{
    number: 8, title: 'Imported eight', body: '', url: 'https://github.com/krnl/atlas/issues/8', labels: [], createdAt: 1,
  }];
  expect(await owner.mutation(internal.github.importBatch, { id: from, issues })).toEqual({ created: 1, skipped: 0 });
  const imported = (await owner.query(api.issues.list, { projectId }))!.rows.find((r) => r.issue.title === issues[0].title)!.issue;
  expect((await owner.mutation(api.issueBulk.move, { issueIds: [imported._id], projectId: destination })).moved).toHaveLength(1);
  expect(await owner.mutation(internal.github.importBatch, { id: from, issues })).toEqual({ created: 0, skipped: 1 });
  expect(await owner.mutation(internal.github.importBatch, { id: to, issues })).toEqual({ created: 1, skipped: 0 });
  // A pre-existing link has the same source when the move history is available.
  await t.run(async (ctx) => {
    const link = (await ctx.db.query('githubLinks').withIndex('by_issueId', (q) => q.eq('issueId', imported._id)).first())!;
    await ctx.db.patch('githubLinks', link._id, { importSource: undefined });
  });
  expect(await owner.mutation(internal.github.importBatch, { id: from, issues })).toEqual({ created: 0, skipped: 1 });
});

test('losing the setup code reply records an interruption and a replay never spends the code again', async () => {
  const { t, owner, ws, projectId } = await world();
  vi.stubEnv('WORKOS_API_KEY', 'test-key');
  vi.stubEnv('WORKOS_CLIENT_ID', 'test-client');
  const session = { user: 'Rohit', sid: 'fixture-setup-session' };
  const callback = async (url: string, code: string) => {
    const state = new URL(url).searchParams.get('state')!;
    const cookie = githubSetupCookie(url, session, true)!.split(';')[0] + '; ' + githubSessionCookie(session, 3600).split(';')[0];
    return t.fetch(`/api/github/setup?installation_id=${INSTALLATION}&code=${code}&state=${encodeURIComponent(state)}`, { headers: { cookie } });
  };
  const url = await owner.mutation(api.github.connectUrl, { projectId });
  let exchanges = 0;
  const otherCalls = fakeGitHub({
    'GET /user_management/users/Rohit/sessions': { data: [{ id: session.sid, status: 'active' }] },
    'GET /user/installations': { installations: [{ id: INSTALLATION }] },
  });
  const provider = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/login/oauth/access_token')) return provider(input, init);
    if (++exchanges === 1) throw new TypeError('the provider spent the code and cut the connection');
    return Response.json({ access_token: 'fixture-only-token' });
  });
  const outcome = `/w/${ws}/p/${projectId}/changelog?github=`;
  expect((await callback(url, 'first-code')).headers.get('location')).toBe(outcome + 'interrupted');
  expect((await callback(url, 'first-code')).headers.get('location')).toBe(outcome + 'interrupted');
  expect(exchanges).toBe(1);
  expect(otherCalls.some((call) => call.startsWith('GET /user/installations'))).toBe(false);
  expect(await owner.query(api.github.forProject, { projectId })).toMatchObject({ connectionInterrupted: true, installations: [] });
  const attempts = await t.run((ctx) => ctx.db.query('githubConnectionAttempts').collect());
  expect(attempts).toHaveLength(1);
  expect(attempts[0].outcome).toBe('interrupted');
  expect(JSON.stringify(attempts)).not.toContain('first-code');

  const fresh = await owner.mutation(api.github.connectUrl, { projectId });
  expect((await callback(fresh, 'fresh-code')).headers.get('location')).toBe(outcome + 'connected');
  expect(exchanges).toBe(2);
  expect((await owner.query(api.github.forProject, { projectId }))?.connectionInterrupted).toBeUndefined();
});

test('losing an installation bearer reply leaves the installation and records reconnect in Settings', async () => {
  const { t, owner, ws, projectId, ownerId } = await world();
  await t.run((ctx) => ctx.db.insert('githubInstallations', {
    workspaceId: ws, installationId: INSTALLATION, account: 'krnl', accountType: 'Organization', addedBy: ownerId,
  }));
  let mints = 0;
  vi.stubGlobal('fetch', async (input: string) => {
    expect(input).toBe(`https://api.github.com/app/installations/${INSTALLATION}/access_tokens`);
    const [staged] = await t.run((ctx) => ctx.db.query('githubConnectionAttempts').collect());
    expect(staged.installation).toMatchObject({ interrupted: false, id: expect.any(String) });
    mints++;
    throw new TypeError('mint reply lost');
  });
  await expect(owner.action(api.github.availableRepos, { projectId })).rejects.toMatchObject({
    data: { code: 'github_connection_interrupted' },
  });
  expect(mints).toBe(1);
  expect(await owner.query(api.github.forProject, { projectId })).toMatchObject({
    connectionInterrupted: true, installed: true, installations: [{ installationId: INSTALLATION }],
  });
});
