// @vitest-environment happy-dom
// Import history: Cancel, pressed while the dialog still asks the server what it holds, reads nothing. No worker
// starts and no preview appears once the answer comes.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const server = vi.hoisted(() => ({ answer: (_: unknown[]) => {}, query: vi.fn() }));
vi.mock('../src/backend/react', () => ({
  useConvex: () => ({ query: server.query }),
  useMutation: () => vi.fn(),
}));
vi.mock('../src/history/HistorySetup', () => ({ ClaudeCodeSetup: () => null }));

const { ImportDialog } = await import('../src/history/import/ImportDialog');

const started = vi.fn();
class FakeWorker {
  onmessage: unknown = null;
  onerror: unknown = null;
  constructor() {
    started();
  }
  postMessage() {}
  terminate() {}
}

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('Worker', FakeWorker);
  started.mockReset();
  server.query.mockReset().mockImplementation(
    () =>
      new Promise<unknown[]>((resolve) => {
        server.answer = resolve;
      }),
  );
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const buttonNamed = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name);

async function chooseFile() {
  await act(() =>
    root.render(
      createElement(
        MemoryRouter,
        null,
        createElement(ImportDialog, { source: 'claude.ai', onSourceChange: () => {}, base: '/history' }),
      ),
    ),
  );
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Export file"]')!;
  expect(input).not.toBeNull();
  const file = new File(['[]'], 'conversations.json', { type: 'application/json' });
  Object.defineProperty(input, 'files', { value: [file] });
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
}

test('Cancel while the counts load reads nothing', async () => {
  await chooseFile();
  expect(buttonNamed('Cancel')).toBeDefined();
  await act(async () => buttonNamed('Cancel')!.click());

  // The server answers both sources after Cancel.
  await act(async () => {
    server.answer([]);
    await Promise.resolve();
    server.answer([]);
    await Promise.resolve();
  });
  expect(server.query).toHaveBeenCalled();
  expect(started).not.toHaveBeenCalled();
  expect(buttonNamed('Cancel')).toBeUndefined();
});

test('closing while the counts load reads nothing', async () => {
  await chooseFile();
  await act(() => root.render(createElement('div')));
  await act(async () => {
    server.answer([]);
    await Promise.resolve();
    server.answer([]);
    await Promise.resolve();
  });
  expect(started).not.toHaveBeenCalled();
});

test('without a cancel, the file is read once the counts come', async () => {
  await chooseFile();
  await act(async () => {
    server.answer([]);
    await Promise.resolve();
    server.answer([]);
    await Promise.resolve();
  });
  expect(started).toHaveBeenCalledTimes(1);
});
