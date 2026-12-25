// Prints are painted away from the page. Where that goes wrong the caller is told, so it paints them itself.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openPainter } from './painter';
import type { Colours, Sheet } from './still';

type Sent = { id: number; look: Record<string, string> };
let worker: FakeWorker;
class FakeWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Sent[] = [];
  handed: unknown[][] = [];
  closed = false;
  constructor() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    worker = this;
  }
  postMessage(order: Sent, handed: unknown[]) {
    this.sent.push(order);
    this.handed.push(handed);
  }
  terminate() {
    this.closed = true;
  }
}
const look = { deep: '#1', ink: '#2', hot: '#3', figure: '#4', bg: '#5', more: 'not a colour of a print' } as unknown as Colours;
const field = () => ({ data: new Float32Array(4), size: 1 });
const sheet = { width: 8, height: 8 } as Sheet;

beforeEach(() => {
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('OffscreenCanvas', class {});
});
afterEach(() => vi.unstubAllGlobals());

test('each print goes to whoever asked for it, in whatever order they are done', async () => {
  const painter = openPainter()!;
  const [a, b] = [new Blob(['a']), new Blob(['b'])];
  const [first, second] = [painter.paint(look, field(), sheet), painter.paint(look, field(), sheet)];
  worker.onmessage!({ data: { id: 1, picture: b } });
  worker.onmessage!({ data: { id: 0, picture: a } });
  expect(await first).toBe(a);
  expect(await second).toBe(b);
  // Only its colours go across, and the drawing is handed over and not copied.
  expect(Object.keys(worker.sent[0].look)).toEqual(['deep', 'ink', 'hot', 'figure', 'bg']);
  expect(worker.handed[0]).toHaveLength(1);
});

test('when it breaks, nothing waits for ever: not what was asked for, and not what is asked for next', async () => {
  const painter = openPainter()!;
  const asked = painter.paint(look, field(), sheet);
  worker.onerror!();
  expect(await asked).toBeNull();
  expect(await painter.paint(look, field(), sheet)).toBeNull();
});

test('closing it ends what is left', async () => {
  const painter = openPainter()!;
  const asked = painter.paint(look, field(), sheet);
  painter.close();
  expect(worker.closed).toBe(true);
  expect(await asked).toBeNull();
});

test('a browser with no such thing has no painter', () => {
  vi.stubGlobal('OffscreenCanvas', undefined);
  expect(openPainter()).toBeNull();
});
