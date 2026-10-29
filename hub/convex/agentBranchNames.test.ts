// KOB-22: an agent that claims an issue is told the branch to use and to name the issue in the PR title,
// so GitHub can link the work (convex/github.ts reads the branch, title and body for issue keys).
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';

type Reply = { status: number; result?: any; error?: { code: string; message: string } };

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'KRNL OS' });
  await owner.mutation(api.projects.update, { projectId, key: 'KOB' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'MacBook' });
  const call = async (action: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const response = await t.fetch('/api/agent', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'codex@test', action, args }),
    });
    return { status: response.status, ...((await response.json()) as object) };
  };
  await call('checkin');
  return { t, owner, workspaceId, projectId, call };
}

/** Connects a repository to a project, as linking one in the GitHub dialog does. */
async function connect(t: ReturnType<typeof setup>, workspaceId: Id<'workspaces'>, projectId: Id<'projects'>, automation = true) {
  await t.run(async (ctx) => {
    const addedBy = (await ctx.db.query('members').collect()).find((m) => m.name === 'Rohit')!._id;
    await ctx.db.insert('githubRepos', {
      workspaceId,
      projectId,
      installationId: 77,
      repoId: Math.floor(Math.random() * 1e9),
      fullName: 'rohit3a/krnl-os',
      defaultBranch: 'main',
      private: true,
      automation,
      addedBy,
    });
  });
}

test('claiming an issue returns a branch name that carries its key, and says where else to put it', async () => {
  const { t, owner, workspaceId, projectId, call } = await world();
  await owner.mutation(api.issues.create, { projectId, title: 'One' });
  const made = await owner.mutation(api.issues.create, { projectId, title: 'Agents name the issue key in branches and PRs' });
  expect(made.key).toBe('KOB-2');

  await connect(t, workspaceId, projectId);
  const claimed = await call('issue_update', { id: made.key, claim: true });
  expect(claimed.status).toBe(200);
  expect(claimed.result).toMatchObject({
    key: 'KOB-2',
    status: 'in_progress',
    suggested_branch: 'kob-2-agents-name-issue-key',
    reminder: 'Put KOB-2 at the start of the PR title, so merging it closes the issue. If the PR is only part of it, write "Part of KOB-2" in the title instead.',
  });
});

// KOB-128: with no repository connected, a merge moves nothing, so the agent is told to set the status itself.
test('in a project with no repository connected, claiming and checking in say a merge moves nothing', async () => {
  const { t, owner, workspaceId, projectId, call } = await world();
  const made = await owner.mutation(api.issues.create, { projectId, title: 'Warn about unconnected repositories' });
  const claimed = await call('issue_update', { id: made.key, claim: true });
  expect(claimed.result.reminder).toBe(
    'Put KOB-1 at the start of the PR title, so the PR links to the issue. No GitHub repository is connected to KRNL OS, so merging a PR won\'t move its issues. Once the PR merges, set the status yourself: In review if the issue\'s description has a Done when list, otherwise Done. If the PR is only part of it, write "Part of KOB-1" in the title and leave the status.',
  );
  // Check-in says the same for the projects of the issues it holds.
  const other = await owner.mutation(api.projects.create, { workspaceId, name: 'WhatChanged' });
  await owner.mutation(api.projects.update, { projectId: other, key: 'WC' });
  const there = await owner.mutation(api.issues.create, { projectId: other, title: 'Elsewhere' });
  await call('issue_update', { id: there.key, claim: true });
  expect((await call('checkin')).result.afterMerge).toBe(
    "No GitHub repository is connected to KRNL OS (KOB) and WhatChanged (WC), so merging a PR won't move their issues. Once the PR merges, set the status yourself: In review if the issue's description has a Done when list, otherwise Done.",
  );
  // A repository whose merges move nothing (automation off) counts as none.
  await connect(t, workspaceId, projectId, false);
  expect((await call('checkin')).result.afterMerge).toMatch(/^No GitHub repository is connected to KRNL OS \(KOB\) and WhatChanged/);
  await connect(t, workspaceId, other);
  expect((await call('checkin')).result.afterMerge).toMatch(/^No GitHub repository is connected to KRNL OS \(KOB\), so/);
  await t.run(async (ctx) => {
    for (const r of await ctx.db.query('githubRepos').collect()) await ctx.db.patch('githubRepos', r._id, { automation: true });
  });
  expect((await call('checkin')).result.afterMerge).toBeUndefined();
});

test('only a claim brings the branch, and every claim does, whatever else it carries', async () => {
  const { owner, projectId, call } = await world();
  const { id, key } = await owner.mutation(api.issues.create, { projectId, title: 'Café résumé export' });
  const plain = await call('issue_update', { id, priority: 2, comment: 'looking' });
  expect(plain.status).toBe(200);
  expect(plain.result.suggested_branch).toBeUndefined();
  expect(plain.result.reminder).toBeUndefined();
  expect((await call('issue', { id })).result.suggested_branch).toBeUndefined();

  // Claimed with a new title in the same call: the branch is for the title it ends up with.
  const claimed = await call('issue_update', { id: key, claim: true, title: '日本語のタイトル' });
  expect(claimed.result).toMatchObject({ title: '日本語のタイトル', suggested_branch: 'kob-1', reminder: expect.stringMatching(/^Put KOB-1 at the start of the PR title/) });
});

test('the first full check-in tells an agent the same thing', async () => {
  const { call } = await world();
  const how = (await call('checkin', { full: true })).result.howTo as string;
  expect(how).toMatch(/returns a branch name to use/);
  expect(how).toMatch(/Put the issue key in the PR title/);
  // KOB-70: and how to name an issue without closing it.
  expect(how).toMatch(/for a PR that is only part of it, write "Part of VAL-3" in the title instead/);
});

test('a run started for an issue is told to put its key in the pull request title', async () => {
  const { t, owner, projectId } = await world();
  const { id, key } = await owner.mutation(api.issues.create, { projectId, title: 'Work' });
  const agentId = (await t.run((ctx) => ctx.db.query('members').collect())).find((m) => m.name === 'codex@test')!._id;
  const runId = await owner.action(api.runs.start, { agentId, prompt: 'Please do it', issueId: id });
  const prompt = (await t.run((ctx) => ctx.db.get('runs', runId)))!.preamble;
  expect(prompt).toContain(`It is about issue ${key}. Put ${key} in the title of any pull request you open.`);
});
