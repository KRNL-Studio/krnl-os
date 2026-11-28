// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';

const toasts = vi.hoisted(() => ({ error: [] as string[], plain: [] as string[] }));
vi.mock('sonner', () => ({
  toast: Object.assign((m: string) => void toasts.plain.push(m), { error: (m: string) => void toasts.error.push(m) }),
}));
const mutation = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('../src/backend/react', () => ({ useMutation: () => mutation.fn }));
vi.mock('../src/lib/reportError', () => ({ reportClientError: vi.fn() }));

const { copyText, useCopy } = await import('../src/lib/clipboard');
const { ErrorBoundary } = await import('../src/ErrorBoundary');
const { useMarkRead, useUnsnooze } = await import('../src/inbox/actions');

let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  toasts.error.length = 0;
  toasts.plain.length = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function clipboard(write: (text: string) => Promise<void>) {
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } });
}

test('a refused copy says so instead of failing quietly', async () => {
  clipboard(() => Promise.reject(new DOMException('Document is not focused', 'NotAllowedError')));
  expect(await copyText('ABC-123')).toBe(false);
  expect(toasts.error).toEqual(['Could not copy. Select the text and copy it by hand.']);

  const written: string[] = [];
  clipboard(async (text) => void written.push(text));
  expect(await copyText('ABC-123')).toBe(true);
  expect(written).toEqual(['ABC-123']);
  expect(toasts.error).toHaveLength(1);
});

test('a copy button shows its tick only after the text was copied', async () => {
  let copy!: (text: string) => Promise<boolean>;
  function Button() {
    const state = useCopy();
    copy = state.copy;
    return createElement('span', null, state.copied ? 'Copied' : 'Copy');
  }
  await act(() => root.render(createElement(Button)));

  clipboard(() => Promise.reject(new Error('denied')));
  await act(() => copy('code'));
  expect(host.textContent).toBe('Copy');

  clipboard(() => Promise.resolve());
  await act(() => copy('code'));
  expect(host.textContent).toBe('Copied');
});

test('the last error screen speaks to a person, reports the error, and offers a way back', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { reportClientError } = await import('../src/lib/reportError');
  let broken = true;
  function Page() {
    if (broken) throw new TypeError("Cannot read properties of undefined (reading 'workspace')");
    return createElement('p', null, 'Back again');
  }
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(Page))));
  expect(host.querySelector('h1')?.textContent).toBe('KRNL OS stopped working');
  expect(host.textContent).not.toContain('Cannot read properties');
  expect(reportClientError).toHaveBeenCalledOnce();

  broken = false;
  const tryAgain = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
  await act(() => tryAgain.click());
  expect(host.textContent).toBe('Back again');
});

test('something thrown as null still shows the error screen', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  function Page(): never {
    throw null;
  }
  await act(() => root.render(createElement(ErrorBoundary, null, createElement(Page))));
  expect(host.querySelector('h1')?.textContent).toBe('KRNL OS stopped working');
});

test('an inbox action resolves to whether it worked, so a failed one keeps the selection', async () => {
  const w = { workspace: { _id: 'w1' } } as unknown as WorkspaceData;
  const results: boolean[] = [];
  function Bar({ act: run }: { act: 'read' | 'wake' }) {
    const markRead = useMarkRead();
    const unsnooze = useUnsnooze();
    useEffect(() => {
      void (run === 'read' ? markRead : unsnooze)(['n1' as never]).then((ok) => results.push(ok));
    }, []); // eslint-disable-line react-hooks/exhaustive-deps
    return null;
  }
  const render = (run: 'read' | 'wake') =>
    act(() =>
      root.render(
        createElement(WorkspaceContext, { value: w }, createElement(Bar, { act: run, key: results.length + run })),
      ),
    );

  mutation.fn = vi.fn().mockRejectedValue(new Error('offline'));
  await render('read');
  await vi.waitFor(() => expect(results).toEqual([false]));
  expect(toasts.error).toEqual(['Something went wrong. Try again.']);

  mutation.fn = vi.fn().mockResolvedValue(null);
  await render('wake');
  await vi.waitFor(() => expect(results).toEqual([false, true]));
});
