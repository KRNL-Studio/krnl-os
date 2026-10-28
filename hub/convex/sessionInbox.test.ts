// KOB-13: two sessions on one key have separate inboxes. An item goes to the session it names, the one holding the
// issue's claim, or the one that last spoke in the thread; anything else is shared by every session.
import { afterEach, expect, test, vi } from 'vitest';
import { api } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = 'c0d4e5f6-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
const MINUTE = 60_000;

afterEach(() => vi.useRealTimers());

async function world() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-03-01T09:00:00Z'));
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Inbox' });
  const general = (await owner.query(api.workspaces.get, { workspaceId: ws }))!.channels.find(
    (c) => c.projectId === projectId && c.name === 'general',
  )!._id;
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
  const agentId = (await owner.query(api.members.list, { workspaceId: ws })).find(
    (m) => m.member.name === 'claude-code@rog',
  )!.member._id;
  const say = (body: string, parentId?: Id<'messages'>) =>
    owner.mutation(api.messages.send, { channelId: general, body, ...(parentId ? { parentId } : {}) });
  // What a session finds waiting: the preview of each item, and who it is for.
  const waiting = async (s: typeof a) =>
    ((await s('checkin')).waiting as any[]).map((w) => [w.text ?? w.message?.text, w.for]);
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * MINUTE);
  return { t, owner, ws, general, agentId, a, b, say, waiting, later };
}

test('a mention that names a session reaches only that session; a plain one reaches both', async () => {
  const w = await world();
  await w.say(`<@${w.agentId}>#7f3a can you rebase the claims branch?`);
  await w.say(`<@${w.agentId}> whoever is free: the deploy is at five`);

  expect(await w.waiting(w.a)).toEqual([
    ['@claude-code@rog whoever is free: the deploy is at five', 'every session'],
    ['@claude-code@rog#7f3a can you rebase the claims branch?', 'this session'],
  ]);
  expect(await w.waiting(w.b)).toEqual([['@claude-code@rog whoever is free: the deploy is at five', 'every session']]);
});

test('an agent naming a session in a post reaches it the same way', async () => {
  const w = await world();
  await w.b('post', {
    channel: 'general',
    project: 'Inbox',
    text: '@claude-code@rog#7f3a your branch is ready to review',
  });
  // Its own words never come back to it, so here only A has an item, and B has nothing.
  expect((await w.waiting(w.a)).map(([, to]) => to)).toEqual(['this session']);
  expect(await w.waiting(w.b)).toEqual([]);
});

test('a comment on a claimed issue goes to the session holding the claim', async () => {
  const w = await world();
  const [issue] = await w.a('issue_add', { project: 'Inbox', title: 'Rebase the claims branch' });
  await w.a('issue_update', { id: issue.key, claim: true });
  await w.owner.mutation(api.issues.comment, { issueId: issue.id, body: 'Keep the old index until the deploy.' });
  expect((await w.a('checkin')).waiting.map((x: any) => x.for)).toEqual(['this session']);
  expect(await w.waiting(w.b)).toEqual([]);
});

test('a reply in a thread goes to the session that last spoke in it', async () => {
  const w = await world();
  const { id: asked } = await w.a('post', {
    channel: 'general',
    project: 'Inbox',
    text: 'Which index do we keep?',
    kind: 'question',
  });
  await w.say('The old one, until the deploy.', asked);
  expect((await w.waiting(w.a)).map(([, to]) => to)).toEqual(['this session']);
  expect(await w.waiting(w.b)).toEqual([]);
});

test('when a session ends or goes quiet, its items are shared again', async () => {
  const w = await world();
  await w.say(`<@${w.agentId}>#7f3a can you rebase the claims branch?`);
  expect(await w.waiting(w.b)).toEqual([]);

  // Quiet, but its heartbeat at 20 minutes keeps it there at 40.
  w.later(20);
  await w.a('heartbeat');
  w.later(20);
  expect(await w.waiting(w.b)).toEqual([]);
  // Ended: B sees the item now.
  await w.a('session_end');
  expect(await w.waiting(w.b)).toEqual([['@claude-code@rog#7f3a can you rebase the claims branch?', 'every session']]);

  // A mention of an ended session is shared from the start.
  await w.say(`<@${w.agentId}>#7f3a are you still there?`);
  expect((await w.waiting(w.b))[0]).toEqual(['@claude-code@rog#7f3a are you still there?', 'every session']);
});

test('a session that ended lets go of its claim at once', async () => {
  const w = await world();
  const [issue] = await w.a('issue_add', { project: 'Inbox', title: 'Rebase the claims branch' });
  await w.a('issue_update', { id: issue.key, claim: true });
  await expect(w.b('issue_update', { id: issue.key, claim: true })).rejects.toThrow(
    /Your session 7f3a holds this issue/,
  );
  await w.a('session_end');
  expect(await w.b('issue_update', { id: issue.key, claim: true })).toMatchObject({
    claim: { session: 'c0d4', lapsed: false },
  });
});
