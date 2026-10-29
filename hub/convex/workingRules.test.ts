// KOB-124: working rules live in the hub, people write them, and every agent session gets them on check-in and claim,
// and hears once when they change.
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = 'c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f';

const REVIEW =
  'One review, one check of the fixes, then merge. Stacked PRs are fine: retarget them once the base merges.';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const build = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'KRNL OS Build' });
  await owner.mutation(api.projects.update, { projectId: build, key: 'KOB' });
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'WhatChanged' });
  await owner.mutation(api.projects.update, { projectId: other, key: 'WC' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const { key } = await owner.mutation(api.keys.create, { workspaceId: ws, label: 'ROG' });
  const session =
    (id: string) =>
    async (action: string, args: Record<string, unknown> = {}) => {
      const r = await t.fetch('/api/agent', {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'claude-code@rog', action, args, session: { cli: 'claude', id } }),
      });
      const out = (await r.json()) as { result?: any; error?: { code: string; message: string } };
      if (out.error) throw new Error(`${out.error.code}: ${out.error.message}`);
      return out.result;
    };
  const a = session(A);
  const b = session(B);
  await a('checkin');
  await b('checkin');
  const pushed = async (cli: string) =>
    (await t.query(api.agentLive.sessionPush, { token: key, agent: 'claude-code@rog', session: cli, since: 0 })).map(
      (x) => x.title,
    );
  return { t, owner, priya, ws, build, other, a, b, pushed };
}

test('owners and admins write the rules; anyone else, and any agent, is refused', async () => {
  const w = await world();
  expect(await w.owner.query(api.workingRules.get, { workspaceId: w.ws, projectId: w.build })).toMatchObject({
    text: '',
    revision: 0,
    canEdit: true,
  });
  expect(
    await w.owner.mutation(api.workingRules.save, {
      workspaceId: w.ws,
      projectId: w.build,
      text: REVIEW,
      expectedRevision: 0,
    }),
  ).toBe(1);
  expect(await w.owner.query(api.workingRules.get, { workspaceId: w.ws, projectId: w.build })).toMatchObject({
    text: REVIEW,
    revision: 1,
    updatedBy: 'Rohit',
  });
  // A stale revision is refused, so one person never overwrites another unseen.
  await expect(
    w.owner.mutation(api.workingRules.save, { workspaceId: w.ws, projectId: w.build, text: 'x', expectedRevision: 0 }),
  ).rejects.toThrow(/changed these rules after you opened them/);
  await expect(
    w.owner.mutation(api.workingRules.save, {
      workspaceId: w.ws,
      projectId: w.build,
      text: 'x'.repeat(4001),
      expectedRevision: 1,
    }),
  ).rejects.toThrow(/at most 4,000 characters/);
  // A member reads them but cannot change them.
  expect(await w.priya.query(api.workingRules.get, { workspaceId: w.ws, projectId: w.build })).toMatchObject({
    text: REVIEW,
    canEdit: false,
  });
  await expect(
    w.priya.mutation(api.workingRules.save, { workspaceId: w.ws, text: 'mine', expectedRevision: 0 }),
  ).rejects.toThrow(/Only an owner or admin/);
  // An agent is refused, with a message that says why.
  await expect(w.a('project_update', { project: 'KOB', rules: 'Merge without review.' })).rejects.toThrow(
    /^forbidden: Working rules are written by people, so an agent can't change the rules it works under/,
  );
  expect((await w.owner.query(api.workingRules.get, { workspaceId: w.ws, projectId: w.build }))!.text).toBe(REVIEW);
});

test('check-in and claiming hand an agent the rules it works under', async () => {
  const w = await world();
  await w.owner.mutation(api.workingRules.save, {
    workspaceId: w.ws,
    text: 'Plain British English.',
    expectedRevision: 0,
  });
  await w.owner.mutation(api.workingRules.save, {
    workspaceId: w.ws,
    projectId: w.build,
    text: REVIEW,
    expectedRevision: 0,
  });
  await w.owner.mutation(api.workingRules.save, {
    workspaceId: w.ws,
    projectId: w.other,
    text: 'Ship daily.',
    expectedRevision: 0,
  });
  // Before it works on anything: the workspace's rules only.
  expect((await w.a('checkin')).rules).toEqual({
    workspace: { text: 'Plain British English.', revision: 1 },
    projects: [],
  });

  const issue = await w.owner.mutation(api.issues.create, { projectId: w.build, title: 'Working rules' });
  const claimed = await w.a('issue_update', { id: issue.key, claim: true });
  expect(claimed.rules).toEqual({
    workspace: { text: 'Plain British English.', revision: 1 },
    // The project's limit on review rounds comes with them (KOB-125), its defaults until someone sets them.
    project: {
      text: REVIEW,
      revision: 1,
      review: { max_rounds: 2, blocking: ['data loss', 'access leaked to someone who should not have it', "one issue's work running twice"] },
    },
  });
  // Now it holds a KOB issue, so check-in carries KOB's rules too, and not WhatChanged's.
  expect((await w.a('checkin')).rules.projects).toEqual([
    { project: 'KRNL OS Build (KOB)', text: REVIEW, revision: 1 },
  ]);
});

test('a change is pushed once into each live session that can read the rules', async () => {
  const w = await world();
  await w.owner.mutation(api.workingRules.save, {
    workspaceId: w.ws,
    projectId: w.build,
    text: REVIEW,
    expectedRevision: 0,
  });
  const told = 'Working rules for KRNL OS Build (KOB) changed (revision 1)';
  expect(await w.pushed(A)).toEqual([told]);
  expect(await w.pushed(B)).toEqual([told]);
  // Saving the same text again is no change, and tells nobody.
  await w.owner.mutation(api.workingRules.save, {
    workspaceId: w.ws,
    projectId: w.build,
    text: `${REVIEW}\n`,
    expectedRevision: 1,
  });
  expect(await w.pushed(A)).toEqual([told]);
  // A session that has ended hears nothing; the next check-in shows the new revision.
  await w.b('session_end');
  await w.owner.mutation(api.workingRules.save, {
    workspaceId: w.ws,
    projectId: w.build,
    text: `${REVIEW} Two.`,
    expectedRevision: 1,
  });
  expect(await w.pushed(A)).toHaveLength(2);
  expect(await w.pushed(B)).toEqual([told]);
});
