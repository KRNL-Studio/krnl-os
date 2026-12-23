// @vitest-environment happy-dom
// On a phone, chat is a list and then a channel. A link that names a channel opens it. The Chat button names one too, and asks for
// the list, also when a channel is open. And what someone has read is kept on the device, so a channel with something new stands out.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { api, type Id } from '../shared/api';
import { chatServer } from './chatServer';

const ui = vi.hoisted(() => ({ phone: true }));
vi.mock('../src/hooks/use-mobile', () => ({ phoneQuery: '(max-width: 767px)', useIsMobile: () => ui.phone, useMediaQuery: () => ui.phone }));

const { AuthProvider } = await import('../src/auth');
const { ConvexProvider } = await import('../src/backend/react');
const { WorkspaceChat } = await import('../src/chat/ChatPage');
const { Regions } = await import('../src/shell/useIndexBesidePage');
const { WorkspaceContext } = await import('../src/shell/workspace');

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  ui.phone = true;
  localStorage.clear();
});

async function mount() {
  const server = chatServer();
  // Nothing is laid out here, so every row of the list counts as on the screen.
  vi.stubGlobal('IntersectionObserver', undefined);
  const design = server.addChannel('design');
  server.post(server.general, 'Hello all');
  server.post(design, 'First sketch');
  const base = `/w/${server.workspaceId}/chat`;
  const host = document.createElement('div');
  const column = document.createElement('div');
  document.body.append(host, column);
  const root = createRoot(host);
  let navigate: NavigateFunction = () => {};
  const Spy = () => {
    navigate = useNavigate();
    return null;
  };
  const render = () =>
    act(() =>
      root.render(
        createElement(AuthProvider, null,
          createElement(ConvexProvider, { client: server.client },
            createElement(MemoryRouter, { initialEntries: [`${base}/${server.general}`] },
              createElement(Spy),
              createElement(Regions.Provider, { value: { column: column as HTMLDivElement, inline: ui.phone } },
                createElement(WorkspaceContext, { value: server.workspace() },
                  createElement(Routes, null, createElement(Route, { path: '/w/:workspaceId/chat/:channelId?', element: createElement(WorkspaceChat) })),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  close = async () => {
    await act(() => root.unmount());
    host.remove();
    column.remove();
    server.close();
  };
  await render();
  await server.settle();
  /** Someone else says something, in another browser. */
  const hear = async (channel: string, body: string, extra: { authorId?: string } = { authorId: 'someone-else' }) => {
    const id = server.post(channel, body, extra);
    // Any write to messages sends the notice a new one does.
    await act(async () => void (await server.client.mutation(api.messages.resolve, { id: id as Id<'messages'>, resolved: false })));
    await server.settle();
  };
  return {
    server,
    design,
    hear,
    go: async (channel: string, to?: { list: true }) => {
      await act(async () => void navigate(channel ? `${base}/${channel}` : base, { state: to }));
      await server.settle();
    },
    /** What is on the screen: the list of channels, the open channel, or both. */
    shows: () => ({ list: !!document.querySelector('.shell-index'), channel: document.querySelector('[role="log"]')?.getAttribute('aria-label') }),
    /** The channel's name in the list. */
    named: (name: string) => [...document.querySelectorAll<HTMLElement>('.shell-index .chat-name')].find((el) => el.textContent?.startsWith(name))!,
  };
}

test('on a phone a link opens its channel, and the Chat button shows the list, also from inside a channel', async () => {
  const chat = await mount();
  expect(chat.shows()).toEqual({ list: false, channel: 'Messages in #general' });
  await chat.go(chat.server.general, { list: true });
  expect(chat.shows()).toEqual({ list: true, channel: undefined });
  await act(async () => chat.named('design').closest<HTMLElement>('[data-slot="list-row"]')!.click());
  await chat.server.settle();
  expect(chat.shows()).toEqual({ list: false, channel: 'Messages in #design' });
  // Chat with no channel named is the list too.
  await chat.go('');
  expect(chat.shows()).toEqual({ list: true, channel: undefined });
});

test('a channel stands out from the moment someone else says something in it until it is opened', async () => {
  ui.phone = false;
  const chat = await mount();
  const isNew = (name: string) => chat.named(name).hasAttribute('data-unread');
  // The first time chat opens on a device, what is there already is not called new.
  expect(isNew('design')).toBe(false);
  await chat.go(chat.design);
  await chat.go(chat.server.general);
  await chat.hear(chat.design, 'Second sketch');
  await chat.hear(chat.server.general, 'Seen as it came');
  expect(isNew('design')).toBe(true);
  expect(chat.named('design').textContent).toContain('new messages');
  expect(isNew('general')).toBe(false);
  // It is new in the channel as well: a line stands over the first thing not seen.
  await chat.go(chat.design);
  expect(isNew('design')).toBe(false);
  const line = document.querySelector('.feed-new');
  expect(line?.nextElementSibling?.textContent).toContain('Second sketch');
  await chat.go(chat.server.general);
  expect(isNew('design')).toBe(false);
  // What I said is never new to me.
  await chat.hear(chat.design, 'From my phone', {});
  expect(isNew('design')).toBe(false);
});
