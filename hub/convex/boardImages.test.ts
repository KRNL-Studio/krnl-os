import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import { sha256 } from './keys';
import { setup, signIn } from '../tests/setup';
import { recordUpload } from '../server/engine/runtime';

/** An owner, a full-access agent key, and helpers to call the agent API as that agent. */
async function world() {
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const { key } = await owner.mutation(api.keys.create, { workspaceId, label: 'Test device' });
  const tokenHash = await sha256(key);
  const agent = (action: string, args: Record<string, unknown> = {}) =>
    t.mutation(internal.agentApi.call, { tokenHash, agent: 'claude@rog', action, args }) as Promise<any>;
  const read = async (action: string, args: Record<string, unknown> = {}) =>
    ((await t.query(internal.agentApi.read, { tokenHash, agent: 'claude@rog', action, args })) as { result: any }).result;
  await agent('checkin');
  return { t, owner, agent, read };
}

/** A stored upload, as the signed upload endpoint records one. */
async function upload(bytes: string, contentType: string) {
  const sha = createHash('sha256').update(bytes).digest('base64');
  return recordUpload({ path: `test-${Math.random().toString(36).slice(2)}`, size: bytes.length, sha256: sha, contentType });
}

test('an agent puts a screenshot on a board as a captioned card, joined by an arrow', async () => {
  const { agent, read } = await world();
  const board = await agent('board_create', { name: 'Customer flow', cards: [{ key: 'start', title: 'Landing page' }] });
  const before = await read('board_read', { id: board.id });
  const start = before.cards[0].id;

  const storageId = await upload('fake-png-bytes', 'image/png');
  const placed = await agent('board_image', { id: board.id, storageId, title: 'Free review result', text: 'Score and fixes', after: start, width: 420 });
  expect(placed.media).toMatch(/^[a-f0-9]{40}\.png$/);
  expect(placed.arrows).toBe(1);

  const after = await read('board_read', { id: board.id });
  expect(after.cards.map((c: { text: string }) => c.text)).toContain('Free review result\nScore and fixes');
  expect(after.arrows).toContain(`${start} → ${placed.card}`);

  // The same picture again reuses the stored media; a later card can link to the image card.
  const again = await agent('board_image', { id: board.id, storageId: await upload('fake-png-bytes', 'image/png'), title: 'Same screen', after: placed.card });
  expect(again.media).toBe(placed.media);

  // board_add can reuse a board's image and link to cards that so far exist only as ops.
  const added = await agent('board_add', { id: board.id, cards: [{ image: placed.media, title: 'Reused' }], link: [{ from: again.card, to: placed.card }] });
  expect(added.added).toHaveLength(1);
});

test('board images refuse non-images, unknown media, unknown cards and new boards with images', async () => {
  const { agent } = await world();
  const board = await agent('board_create', { name: 'Flow', cards: [{ title: 'One' }] });

  await expect(agent('board_image', { id: board.id, storageId: await upload('%PDF-1.7', 'application/pdf') }))
    .rejects.toThrow(/not a PNG, JPEG, GIF or WebP/);
  await expect(agent('board_image', { id: board.id, storageId: await upload('img', 'image/jpeg'), after: 'c-missing' }))
    .rejects.toThrow(/not on the board/);
  await expect(agent('board_add', { id: board.id, cards: [{ image: 'a'.repeat(40) + '.png' }] }))
    .rejects.toThrow(/No image/);
  await expect(agent('board_add', { id: board.id, cards: [{ image: '../etc/passwd' }] }))
    .rejects.toThrow(/board media name/);
  await expect(agent('board_create', { name: 'Bad', cards: [{ image: 'a'.repeat(40) + '.png' }] }))
    .rejects.toThrow(/no images yet/);
});

test('an upload claimed by one board cannot be placed on another', async () => {
  const { agent } = await world();
  const first = await agent('board_create', { name: 'First', cards: [{ title: 'A' }] });
  const second = await agent('board_create', { name: 'Second', cards: [{ title: 'B' }] });
  const storageId = await upload('screen', 'image/webp');
  await agent('board_image', { id: first.id, storageId, title: 'Mine' });
  await expect(agent('board_image', { id: second.id, storageId, title: 'Not mine' })).rejects.toThrow(/another board/);
});

test('an agent reads a board with every unsaved edit, deletion and checklist tick, not only additions', async () => {
  const { t, owner, agent, read } = await world();
  const board = await agent('board_create', {
    name: 'Launch',
    cards: [{ key: 'a', title: 'Plan', text: 'Old words' }, { key: 'b', checklist: ['Ship', 'Tell people'] }, { key: 'c', title: 'Scrap' }],
    arrows: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }],
  });
  const json = await t.run(async (ctx) => JSON.parse((await ctx.db.get('boards', board.id))!.board));
  const [plan, list, scrap] = json.cards as { id: string; components: { id: string; kind: string }[] }[];
  const textCmp = plan.components.find((k) => k.kind === 'text')!.id;
  const listCmp = list.components[0].id;
  const op = (value: unknown) => ({ hid: Math.random().toString(36), label: 'edit', op: JSON.stringify(value), inv: '{"type":"noop"}' });
  await owner.mutation(api.boards.appendOps, {
    boardId: board.id,
    ops: [
      op({ type: 'patchComponent', cardId: plan.id, cmpId: textCmp, patch: { text: 'New words' } }),
      op({ type: 'patchComponent', cardId: list.id, cmpId: listCmp, patch: { done: [true, false] } }),
      op({ type: 'deleteCard', cardId: scrap.id }),
    ],
  });
  const seen = await read('board_read', { id: board.id });
  expect(seen.cards.map((c: { text: string }) => c.text)).toEqual(['Plan\nNew words', '[x] Ship\n[ ] Tell people']);
  expect(seen.arrows).toEqual([`${plan.id} → ${list.id}`]);
});
