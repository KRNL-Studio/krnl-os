// @vitest-environment happy-dom
// The document editor watches the whole page for its portalled menus. Before, it relabelled the editor and read
// every table on each mutation anywhere in the app; now it does that at most once a frame.
import { expect, test, vi } from 'vitest';
import { observeOncePerFrame } from '../src/lib/frameObserver';

const flush = () => new Promise((r) => setTimeout(r, 0));

function frames() {
  const queue = new Map<number, () => void>();
  let next = 1;
  return {
    request: (run: () => void) => {
      queue.set(next, run);
      return next++;
    },
    cancel: (id: number) => void queue.delete(id),
    run: () => {
      const runs = [...queue.values()];
      queue.clear();
      runs.forEach((run) => run());
    },
    get size() {
      return queue.size;
    },
  };
}

test('many mutations in one frame run the callback once', async () => {
  const frame = frames();
  const callback = vi.fn();
  const root = document.createElement('div');
  document.body.append(root);
  const stop = observeOncePerFrame(root, { childList: true, subtree: true }, callback, frame);
  for (let i = 0; i < 20; i++) root.append(document.createElement('span'));
  await flush();
  expect(callback).not.toHaveBeenCalled();
  expect(frame.size).toBe(1);
  frame.run();
  expect(callback).toHaveBeenCalledTimes(1);
  // A later mutation is a new frame.
  root.append(document.createElement('span'));
  await flush();
  frame.run();
  expect(callback).toHaveBeenCalledTimes(2);
  stop();
  root.remove();
});

test('stopping cancels a frame that was waiting and ignores later mutations', async () => {
  const frame = frames();
  const callback = vi.fn();
  const root = document.createElement('div');
  document.body.append(root);
  const stop = observeOncePerFrame(root, { childList: true }, callback, frame);
  root.append(document.createElement('span'));
  await flush();
  stop();
  expect(frame.size).toBe(0);
  root.append(document.createElement('span'));
  await flush();
  frame.run();
  expect(callback).not.toHaveBeenCalled();
  root.remove();
});
