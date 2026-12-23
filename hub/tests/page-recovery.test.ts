// @vitest-environment happy-dom
import { act, createElement as h, lazy, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { PanelBoundary } from '../src/shell/PanelBoundary';
import { ErrorBoundary } from '../src/ErrorBoundary';
import { ChunkFailure } from '../src/shell/ChunkFailure';

vi.mock('../src/backend/react', () => ({
  useConvex: () => ({}),
  useHomeAnswering: () => ({ answering: true }),
}));

let root: Root;
let host: HTMLElement;
let navigate: NavigateFunction;
let online: boolean;
const reload = vi.fn();
const head = vi.fn();
const key = 'atlas.chunkReload';
const missing = new TypeError('Failed to fetch dynamically imported module: /assets/MyIssues-old.js');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
  sessionStorage.clear();
  online = true;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.spyOn(window.location, 'reload').mockImplementation(reload.mockClear());
  vi.stubGlobal('fetch', head.mockReset().mockResolvedValue(new Response()));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pages() {
  const Mine = lazy(() => Promise.reject(missing));
  function Pages() {
    navigate = useNavigate();
    return h(
      PanelBoundary,
      { label: 'page' },
      h(
        Suspense,
        null,
        h(
          Routes,
          null,
          h(Route, { path: '/', element: h('input', { placeholder: 'Issue title' }) }),
          h(Route, { path: '/mine', element: h(Mine) }),
        ),
      ),
    );
  }
  return h(MemoryRouter, null, h(Pages));
}

async function openMine() {
  await act(() => root.render(pages()));
  await act(async () => void navigate('/mine'));
  expect(host.querySelector('[role=alert]')).not.toBeNull();
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = () => host.querySelector('button');

test('an opened page reloads once the home answers, at most once a minute and never offline', async () => {
  const answer = Promise.withResolvers<Response>();
  head.mockReturnValueOnce(answer.promise).mockResolvedValueOnce(new Response(null, { status: 503 }));
  await openMine();
  expect(head).toHaveBeenCalledOnce();
  // The connection drops while a successful HEAD is in flight. Even loopback can still answer.
  online = false;
  answer.resolve(new Response());
  await advance(1000);
  expect(reload).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
  online = true;
  await act(async () => void window.dispatchEvent(new Event('online')));
  await advance(10_000);
  expect(reload).toHaveBeenCalledOnce();
  await act(async () => void navigate(-1));
  await act(async () => void navigate('/mine'));
  await advance(30_000);
  expect(reload).toHaveBeenCalledOnce();
  expect(button()?.textContent).toBe('Reload');
});

test('someone typing on another page is never reloaded out of their text', async () => {
  const answer = Promise.withResolvers<Response>();
  head.mockReturnValueOnce(answer.promise);
  await openMine();
  await act(async () => void navigate(-1));
  const title = host.querySelector('input')!;
  const draft = 'Check the launch again before Monday';
  title.value = draft;
  answer.resolve(new Response());
  await advance(60_000);
  expect(reload).not.toHaveBeenCalled();
  expect(head).toHaveBeenCalledOnce();
  expect(host.querySelector('input')?.value).toBe(draft);
  // A fresh visit to the failed page can ask again.
  await act(async () => void navigate('/mine'));
  expect(reload).toHaveBeenCalledOnce();
});

test('nobody is left on a blank screen or a dead panel without a button', async () => {
  vi.stubGlobal('sessionStorage', {
    getItem: () => null,
    setItem: vi.fn().mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError');
    }),
  });
  await openMine();
  expect(reload).not.toHaveBeenCalled();
  expect(host.textContent).toContain('This page could not load');
  expect(button()?.textContent).toBe('Reload');
  button()!.click();
  expect(reload).toHaveBeenCalledOnce();
});

test('a stalled probe leaves a way out and a blocked storage read never starts a probe', async () => {
  head.mockReturnValueOnce(new Promise(() => {}));
  await openMine();
  expect(button()?.textContent).toBe('Reload');
  await act(async () => void navigate(-1));
  vi.stubGlobal('sessionStorage', {
    getItem: () => {
      throw new DOMException('Blocked');
    },
  });
  await act(async () => void navigate('/mine'));
  expect(head).toHaveBeenCalledOnce();
  expect(button()?.textContent).toBe('Reload');
  expect(reload).not.toHaveBeenCalled();
});

test('unmounting the failed view stops its retries even at the same address', async () => {
  head.mockRejectedValueOnce(new Error('Disconnected'));
  await openMine();
  await act(() => root.render(h('input')));
  await advance(10_000);
  expect(head).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
});

test('a cached offline failure and a failure above the router give no evidence of an update', async () => {
  sessionStorage.setItem(key, String(Date.now()));
  online = false;
  await openMine();
  online = true;
  await act(async () => void window.dispatchEvent(new Event('online')));
  await act(async () => void navigate(-1));
  await act(async () => void navigate('/mine'));
  expect(host.textContent).toContain('This page could not load');
  expect(button()?.textContent).toBe('Reload');
  const Broken = () => {
    throw missing;
  };
  await act(() => root.render(h(ErrorBoundary, null, h(Broken))));
  expect(host.textContent).toContain('This page could not load');
  expect(button()?.textContent).toBe('Reload');
  expect(head).not.toHaveBeenCalled();
});

test('a tab hidden during the probe waits and asks again when shown', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const answer = Promise.withResolvers<Response>();
  head.mockReturnValueOnce(answer.promise);
  await openMine();
  visibility.mockReturnValue('hidden');
  answer.resolve(new Response());
  await advance(30_000);
  expect(reload).not.toHaveBeenCalled();
  expect(head).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(key)).toBeNull();
  visibility.mockReturnValue('visible');
  await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
  expect(head).toHaveBeenCalledTimes(2);
  expect(reload).toHaveBeenCalledOnce();
});

test('a static host answering during a home outage cannot reload the page', async () => {
  const answer = Promise.withResolvers<Response>();
  head.mockReturnValueOnce(answer.promise);
  await act(() => root.render(h(ChunkFailure, { answering: true })));
  await act(() => root.render(h(ChunkFailure, { answering: false })));
  answer.resolve(new Response());
  await advance(10_000);
  expect(reload).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
  await act(async () => root.render(h(ChunkFailure, { answering: true })));
  expect(head).toHaveBeenCalledTimes(2);
  expect(reload).toHaveBeenCalledOnce();
});

test.each(['data-closed', 'data-ending-style'])('the phone sidebar with %s no longer blocks recovery', async (attribute) => {
  const sidebar = document.body.appendChild(document.createElement('div'));
  sidebar.setAttribute('role', 'dialog');
  sidebar.dataset.slot = 'sidebar';
  sidebar.setAttribute(attribute, '');
  try {
    await openMine();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    sidebar.remove();
  }
});

test.each(['dialog', 'input', 'textarea', 'contenteditable'])('an open or focused %s makes reload a manual choice', async (kind) => {
  const answer = Promise.withResolvers<Response>();
  head.mockReturnValueOnce(answer.promise);
  await openMine();
  const editor = document.createElement(kind === 'dialog' || kind === 'contenteditable' ? 'div' : kind);
  document.body.append(editor);
  try {
    if (kind === 'dialog') editor.setAttribute('role', 'dialog');
    else {
      if (kind === 'contenteditable') editor.contentEditable = 'true';
      editor.tabIndex = 0;
      editor.focus();
    }
    answer.resolve(new Response());
    await advance(1000);
    editor.remove();
    await advance(60_000);
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(button()?.textContent).toBe('Reload');
    button()!.click();
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    editor.remove();
  }
});

test('a malformed module offers Reload instead of retrying the same cached syntax error', async () => {
  const Broken = lazy(() => Promise.reject(new SyntaxError('Unexpected token')));
  await act(async () => root.render(h(MemoryRouter, null, h(PanelBoundary, { label: 'page' }, h(Broken)))));
  expect(button()?.textContent).toBe('Reload');
  button()!.click();
  expect(reload).toHaveBeenCalledOnce();
});

test('a home that keeps failing leaves Reload to the person after twelve attempts', async () => {
  head.mockResolvedValue(new Response(null, { status: 503 }));
  await openMine();
  await advance(120_000);
  expect(head).toHaveBeenCalledTimes(12);
  expect(host.textContent).toContain('This page could not load');
  head.mockResolvedValue(new Response());
  await advance(60_000);
  expect(head).toHaveBeenCalledTimes(12);
  expect(reload).not.toHaveBeenCalled();
  button()!.click();
  expect(reload).toHaveBeenCalledOnce();
});
