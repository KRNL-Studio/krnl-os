// @vitest-environment happy-dom
// Each page of a project is code of its own. While it comes the page before it stays, and nothing shows a wait: React holds a page back for
// a third of a second after one.
import { act, createElement as h, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router';
import { afterAll, expect, test, vi } from 'vitest';

let come = () => {};
const chat = vi.hoisted(() => ({ asked: 0, here: undefined as Promise<void> | undefined }));
vi.mock('../src/pages/Now', () => ({ Now: () => 'Overview' }));
vi.mock('../src/shell/workspace', () => ({ useProject: () => ({ project: {} }), useWorkspace: () => ({}) }));
vi.mock('../src/chat/ChatPage', async () => {
  chat.asked++;
  await chat.here;
  return { ProjectChat: () => 'Chat' };
});
const { ProjectPage } = await import('../src/pages/Project');

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const host = document.body.appendChild(document.createElement('div'));
const root = createRoot(host);
afterAll(async () => {
  await act(() => root.unmount());
  vi.unstubAllGlobals();
});

test('a project opens without the pages in it, and the last page stays until the next is here', async () => {
  chat.here = new Promise((r) => (come = r));
  const seen: string[] = [];
  new MutationObserver(() => seen.push(host.textContent)).observe(host, { childList: true, subtree: true, characterData: true });
  let go = (_: string): unknown => _;
  const Shell = () => {
    go = useNavigate();
    return h(Suspense, { fallback: 'Waiting' }, h(Routes, null, h(Route, { path: '/p/:projectId/*', element: h(ProjectPage) })));
  };
  await act(async () => root.render(h(MemoryRouter, { initialEntries: ['/p/one'] }, h(Shell))));
  expect(host.textContent).toBe('Overview');
  expect(chat.asked).toBe(0);
  await act(async () => void go('/p/one/chat'));
  expect(chat.asked).toBe(1);
  expect(host.textContent).toBe('Overview');
  await act(async () => come());
  await vi.waitFor(() => expect(host.textContent).toBe('Chat'));
  expect(seen).not.toContain('Waiting');
});
