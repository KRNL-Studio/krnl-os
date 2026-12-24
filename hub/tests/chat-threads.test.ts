// @vitest-environment happy-dom
// The threads beside a channel come from the core, some at a time. A core from before it could say gives the ones that are in the
// messages on the page, as every core did.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { chatServer } from './chatServer';

vi.mock('../src/hooks/use-mobile', () => ({ phoneQuery: '(max-width: 767px)', useIsMobile: () => false, useMediaQuery: () => false }));

const { AuthProvider } = await import('../src/auth');
const { ConvexProvider } = await import('../src/backend/react');
const { WorkspaceChat } = await import('../src/chat/ChatPage');
const { WorkspaceContext } = await import('../src/shell/workspace');

let close: (() => Promise<void>) | undefined;
afterEach(async () => close?.());

/** A channel with this many threads, open. */
async function open(count: number, change: (server: ReturnType<typeof chatServer>) => void = () => {}) {
  const server = chatServer();
  for (let i = 1; i <= count; i++) server.post(server.general, 'An answer', { parentId: server.post(server.general, `Thread ${i}`) });
  change(server);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  close = async () => {
    server.release();
    await act(() => root.unmount());
    host.remove();
    server.close();
  };
  await act(() =>
    root.render(
      createElement(AuthProvider, null,
        createElement(ConvexProvider, { client: server.client },
          createElement(MemoryRouter, { initialEntries: [`/w/${server.workspaceId}/chat/${server.general}`] },
            createElement(WorkspaceContext, { value: server.workspace() },
              createElement(Routes, null, createElement(Route, { path: '/w/:workspaceId/chat/:channelId?', element: createElement(WorkspaceChat) })))))),
    ),
  );
  await server.settle();
  const index = () => host.querySelector('.shell-index')!;
  const threads = () => [...index().querySelectorAll('[data-slot="list-row"]')].flatMap((row) => row.textContent?.match(/^Thread \d+/)?.[0] ?? []);
  const more = () => [...index().querySelectorAll('button')].find((b) => b.textContent === 'Show more');
  return { server, threads, more };
}

test('more threads come when they are asked for, and the ones on show stay meanwhile', async () => {
  const { server, threads, more } = await open(23);
  expect(threads()).toHaveLength(20);
  expect(threads()[0]).toBe('Thread 23');
  server.hold('messages:threads');
  await act(async () => more()!.click());
  expect(threads()).toHaveLength(20);
  expect(more()).toBeDefined();
  server.release();
  await server.settle();
  expect(threads()).toHaveLength(23);
  expect(more()).toBeUndefined();
});

test('a core that cannot say leaves the threads of the messages that are here', async () => {
  const { threads, more } = await open(3, (server) => server.without('messages:threads'));
  expect(threads()).toEqual(['Thread 3', 'Thread 2', 'Thread 1']);
  expect(more()).toBeUndefined();
});
