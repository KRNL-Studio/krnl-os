import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { setup, signIn } from '../tests/setup';

test('board edits arrive as ops and an archived board disappears', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Plan' });
  expect((await owner.query(api.boards.load, { boardId }))?.name).toBe('Plan');

  await owner.mutation(api.boards.appendOps, { boardId, ops: [
    { hid: 'one', label: 'Add card', op: '{"type":"createCard"}', inv: '{"type":"deleteCard"}' },
  ] });
  const ops = await owner.query(api.boards.ops, { boardId, after: 0 });
  expect(ops).toHaveLength(1);
  expect(ops[0].hid).toBe('one');

  await owner.mutation(api.boards.update, { boardId, archived: true });
  expect(await owner.query(api.boards.load, { boardId })).toBeNull();
  expect((await owner.query(api.boards.list, { workspaceId }))?.boards).toEqual([]);
});

test('outsiders cannot read or change boards', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Private' });
  const stranger = await signIn(t, 'Stranger');
  expect(await owner.query(internal.boards.canPreview, { boardId })).toBe(true);
  expect(await stranger.query(internal.boards.canPreview, { boardId })).toBe(false);
  expect(await stranger.query(api.boards.load, { boardId })).toBeNull();
  expect(await stranger.query(api.boards.ops, { boardId, after: 0 })).toEqual([]);
  await expect(stranger.mutation(api.boards.appendOps, { boardId, ops: [] })).rejects.toThrow();
});
