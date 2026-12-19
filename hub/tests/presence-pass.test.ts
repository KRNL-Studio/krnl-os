import { expect, test } from 'vitest';
import { api } from '../shared/api';
import { setup, signIn } from './setup';
import { boardPresenceId, verifyPresence } from '../shared/presence';

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const vale = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Vale' });
  const w = await owner.query(api.workspaces.get, { workspaceId: ws });
  const general = w!.channels.find((c) => !c.projectId)!._id;
  const valeChat = w!.channels.find((c) => c.projectId === vale)!._id;
  const ownerId = w!.me._id;
  return { t, owner, ownerId, ws, vale, general, valeChat };
}

type World = Awaited<ReturnType<typeof world>>;

async function join(w: World, name: string, opts: Record<string, unknown> = {}) {
  const { display } = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.ws, ...opts });
  const who = await signIn(w.t, name);
  await who.mutation(api.rooms.enter, { code: display });
  const members = await w.owner.query(api.members.list, { workspaceId: w.ws });
  return { who, id: members.find((m) => m.member.name === name)!.member._id };
}

test('10. a presence pass names its member, so nobody can speak as someone else', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const mine = await priya.who.query(api.presence.room, { roomId: w.ws });
  expect(mine.memberId).toBe(priya.id);
  expect(await verifyPresence(mine.key, mine.topic, { userId: priya.id, pass: mine.pass })).toBe(true);
  // Priya's pass does not let her say Rohit is here, or work in another room.
  expect(await verifyPresence(mine.key, mine.topic, { userId: w.ownerId, pass: mine.pass })).toBe(false);
  expect(await verifyPresence(mine.key, 'atlas-p-other', { userId: priya.id, pass: mine.pass })).toBe(false);
  expect(await verifyPresence(mine.key, mine.topic, { userId: w.ownerId })).toBe(false);
});

test('10a. a board presence pass names its member and their name, only for those who can see the board', async () => {
  const w = await world();
  const priya = await join(w, 'Priya');
  const boardId = await w.owner.mutation(api.boards.create, { workspaceId: w.ws, projectId: w.vale, name: 'Plan' });
  const mine = (await priya.who.query(api.presence.boardRoom, { boardId }))!;
  expect([mine.memberId, mine.name]).toEqual([priya.id, 'Priya']);
  const as = (id: string, name: string) => ({ userId: boardPresenceId(id, name), pass: mine.pass });
  expect(await verifyPresence(mine.key, mine.topic, as(priya.id, 'Priya'))).toBe(true);
  // Her pass does not let her go by another name, or say someone else is here.
  expect(await verifyPresence(mine.key, mine.topic, as(priya.id, 'Rohit'))).toBe(false);
  expect(await verifyPresence(mine.key, mine.topic, as(w.ownerId, 'Priya'))).toBe(false);
  // One room a board, apart from the workspace's.
  expect((await priya.who.query(api.presence.room, { roomId: w.ws })).topic).not.toBe(mine.topic);
  const other = await w.owner.mutation(api.boards.create, { workspaceId: w.ws, projectId: w.vale, name: 'Other' });
  expect((await priya.who.query(api.presence.boardRoom, { boardId: other }))!.topic).not.toBe(mine.topic);
  // Someone who cannot see the board, and an archived board, have no room.
  const stranger = await signIn(w.t, 'Stranger');
  await stranger.mutation(api.workspaces.create, { name: 'Elsewhere' });
  expect(await stranger.query(api.presence.boardRoom, { boardId })).toBeNull();
  await w.owner.mutation(api.boards.update, { boardId, archived: true });
  expect(await priya.who.query(api.presence.boardRoom, { boardId })).toBeNull();
});
