import { expect, test } from 'vitest';
import { nextWindow, OPS_WINDOW } from '../src/boards/opsWindow';
import { api } from '../shared/api';
import { setup, signIn } from './setup';

test('the window stays for 20 changes and moves to the last one seen at 21', () => {
  expect(OPS_WINDOW).toBe(20);
  expect(nextWindow(0, 5, 5)).toBe(5);
  expect(nextWindow(20, 5, 90)).toBe(5);
  expect(nextWindow(21, 5, 90)).toBe(90);
});

// The same steps as BoardPage's, on the real core: hand on what is new, then move the window.
test('a canvas gets every change once and in order, through bursts and after falling behind', async () => {
  const owner = await signIn(setup(), 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const boardId = await owner.mutation(api.boards.create, { workspaceId, name: 'Map' });
  const sent: string[] = [];
  const append = async (count: number) => {
    // The core takes 200 changes at once.
    for (let left = count; left > 0; left -= 200) {
      const ops = Array.from({ length: Math.min(left, 200) }, () => {
        const hid = `h${sent.length}`;
        sent.push(hid);
        const op = JSON.stringify({ type: 'moveCard', cardId: 'a', x: sent.length, y: 0 });
        return { hid, label: 'Move', op, inv: op };
      });
      await owner.mutation(api.boards.appendOps, { boardId, ops });
    }
  };

  let after = 0;
  let lastSeen = 0;
  const seen = new Set<string>();
  const got: string[] = [];
  const times: number[] = [];
  /** Follows the canvas until the window stands still. Gives the size of each answer. */
  const follow = async () => {
    const sizes: number[] = [];
    for (;;) {
      const ops = await owner.query(api.boards.ops, { boardId, after });
      sizes.push(ops.length);
      for (const op of ops) {
        if (seen.has(op._id)) continue;
        seen.add(op._id);
        got.push(op.hid);
        times.push(op._creationTime);
        lastSeen = Math.max(lastSeen, op._creationTime);
      }
      const start = nextWindow(ops.length, after, lastSeen);
      if (start === after) return sizes;
      after = start;
    }
  };

  // One at a time: no answer has more than the window and the change that moves it.
  let most = 0;
  for (let i = 0; i < 60; i++) {
    await append(1);
    most = Math.max(most, ...(await follow()));
  }
  expect(most).toBe(OPS_WINDOW + 1);
  // At, just over and far over the window, each heard of as one change.
  for (const burst of [OPS_WINDOW, OPS_WINDOW + 1, 45, 200]) {
    await append(burst);
    await follow();
    expect(got).toEqual(sent);
  }
  // Away for more than one answer holds (the core sends 1,000 at most).
  await append(1_050);
  expect(await follow()).toContain(1_000);
  expect(got).toEqual(sent);
  // What makes it safe: no change has a time at or before one already stored.
  expect(times.every((time, i) => i === 0 || time > times[i - 1])).toBe(true);
});
