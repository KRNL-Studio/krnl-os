// @vitest-environment happy-dom
// A link to a channel that is not here never opens another channel, where a message meant for it would land (QH-03).
// One that was deleted, or never was, is Not found with no box to type in (spec 3.18). One that was archived says so,
// as an archived page or board does: Restore for an owner or admin, and for anyone else where it can be restored. An
// inbox item about a message in an archived channel links to that channel's page, so it lands here too. When a channel
// goes while someone is typing in it, what they typed is shown to copy, not posted elsewhere. The server's answers come
// from a hand-written stand-in (tests/chatServer.ts).
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { AuthProvider } from '../src/auth';
import { ConvexProvider } from '../src/backend/react';
import { ProjectChat, WorkspaceChat } from '../src/chat/ChatPage';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import { chatServer } from './chatServer';

// Every row is on screen: the browser here never says so by itself, and a row asks for its last message only then.
vi.mock('../src/shell/useRowVisibility', () => ({ useRowVisibility: () => ({ ref: { current: null }, visible: true }) }));

const notFound = 'This channel does not exist or was deleted';
let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  localStorage.clear();
});

async function mount() {
  const server = chatServer();
  server.post(server.projectGeneral, 'Project chat says hello');
  localStorage.clear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let as = (w: WorkspaceData) => w;
  const render = (path: string) =>
    act(() =>
      root.render(
        createElement(AuthProvider, null,
          createElement(ConvexProvider, { client: server.client },
            createElement(MemoryRouter, { initialEntries: [path], key: path },
              createElement(WorkspaceContext, { value: as(server.workspace()) },
                createElement(Routes, null,
                  createElement(Route, { path: '/w/:workspaceId/p/:projectId/chat/:channelId?', element: createElement(ProjectChat) }),
                  createElement(Route, { path: '/w/:workspaceId/chat/:channelId', element: createElement(WorkspaceChat) }),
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
    document.body.innerHTML = '';
    server.close();
  };
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea');
  const type = (text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box()!, text);
      box()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const button = (name: string) => [...host.querySelectorAll<HTMLElement>('button, a')].find((b) => b.textContent?.trim() === name);
  return {
    server,
    host,
    box,
    type,
    button,
    render,
    /** Draw the workspace as a member who is not an owner or admin sees it. */
    asMember: () => (as = (w) => ({ ...w, me: { ...w.me, role: 'member' } }) as WorkspaceData),
    base: `/w/${server.workspaceId}/p/${server.projectId}/chat`,
    open: async (path: string) => {
      await render(path);
      await server.settle();
    },
  };
}

test('the list shows the last thing said in each channel, and says when nothing has been', async () => {
  const chat = await mount();
  chat.server.addChannel('design', true);
  await chat.open(chat.base);
  await vi.waitFor(async () => {
    await chat.server.settle();
    const details = [...chat.host.querySelectorAll('.shell-index [data-slot=row-description]')];
    expect(details.map((row) => row.textContent)).toEqual([
      expect.stringContaining('You: Project chat says hello'),
      'No messages yet',
    ]);
  });
});

test('a link to a channel that never was is Not found, with no box and the way back to the project chat', async () => {
  const chat = await mount();
  await chat.open(`${chat.base}/kd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa`);
  expect(chat.host.textContent).toContain(notFound);
  expect(chat.host.textContent).not.toContain('Project chat says hello');
  expect(chat.box()).toBeNull();
  expect(chat.host.querySelector<HTMLAnchorElement>('[data-slot="not-found"] a')?.getAttribute('href')).toBe(chat.base);
  // A link with the wrong shape is Not found without asking the server.
  await chat.open(`${chat.base}/not-a-channel`);
  expect(chat.host.textContent).toContain(notFound);

  // The project's chat with no channel named still opens its #general.
  await chat.open(chat.base);
  await vi.waitFor(async () => {
    await chat.server.settle();
    expect(chat.host.textContent).toContain('Project chat says hello');
  });
});

test('a channel deleted while someone types in it is Not found, and keeps what was typed to copy', async () => {
  const chat = await mount();
  const design = chat.server.addChannel('design', true);
  await chat.open(`${chat.base}/${design}`);
  await vi.waitFor(async () => {
    await chat.server.settle();
    expect(chat.box()?.disabled).toBe(false);
  });
  await chat.type('Half written for design');
  chat.server.channels.splice(chat.server.channels.findIndex((c) => c._id === design), 1);
  await chat.open(`${chat.base}/${design}`);
  expect(chat.host.textContent).toContain(notFound);
  expect(chat.box()).toBeNull();
  const kept = chat.host.querySelector('[data-unsent-draft]');
  expect(kept?.textContent).toContain('Half written for design');
  expect(kept?.textContent).toContain('It was not posted anywhere');
  // Nothing reached the project's chat.
  expect(chat.server.bodies(chat.server.projectGeneral)).toEqual(['Project chat says hello']);

  // Let it go: it is gone from this device too.
  await act(async () => chat.button('Discard')!.click());
  expect(chat.host.querySelector('[data-unsent-draft]')).toBeNull();
  expect(localStorage.length).toBe(0);
});

test('an archived channel says so, and an owner or admin restores it there, typing and all', async () => {
  const chat = await mount();
  const design = chat.server.addChannel('design', true);
  await chat.open(`${chat.base}/${design}`);
  await vi.waitFor(async () => {
    await chat.server.settle();
    expect(chat.box()?.disabled).toBe(false);
  });
  await chat.type('Half written for design');
  await chat.server.archive(design);
  // An inbox item about a message in it links here, as every link to the channel does.
  await chat.open(`${chat.base}/${design}`);
  // The page says which channel: on a computer the project's tabs take the header, so the line names it.
  expect(chat.host.querySelector('[data-slot="archived"]')?.textContent).toContain('#design is archived');
  expect(chat.host.textContent).not.toContain(notFound);
  // The page's heading is the channel, not "Not found".
  expect(chat.host.querySelector('h1')?.textContent).toBe('design');
  expect(chat.box()).toBeNull();
  expect(chat.host.querySelector('[data-unsent-draft]')?.textContent).toContain('Half written for design');

  await act(async () => chat.button('Restore')!.click());
  await chat.server.settle();
  expect(chat.server.channels.find((c) => c._id === design)!.archivedAt).toBeUndefined();
  // The workspace's channels now hold it again: the page is the channel, and the typing is back in its box.
  await chat.open(`${chat.base}/${design}`);
  await vi.waitFor(async () => {
    await chat.server.settle();
    expect(chat.box()?.value).toBe('Half written for design');
  });
});

test('a member who cannot restore an archived channel is told who can, and where, with the way back', async () => {
  const chat = await mount();
  chat.asMember();
  const old = chat.server.addChannel('old-launch');
  chat.server.channels.find((c) => c._id === old)!.archivedAt = chat.server.tick();
  await chat.open(`/w/${chat.server.workspaceId}/chat/${old}`);
  expect(chat.host.querySelector('[data-slot="archived"]')?.textContent).toContain('#old-launch is archived');
  expect(chat.host.textContent).toContain('An owner or admin can restore it in Settings, under Archive.');
  expect(chat.button('Restore')).toBeUndefined();
  expect(chat.button('Go to #general')?.getAttribute('href')).toBe(`/w/${chat.server.workspaceId}/chat/${chat.server.general}`);
});

test("an archived channel linked under another project's chat is Not found there", async () => {
  const chat = await mount();
  // A workspace channel, archived, linked as if it were the project's.
  const old = chat.server.addChannel('old-launch');
  chat.server.channels.find((c) => c._id === old)!.archivedAt = chat.server.tick();
  await chat.open(`${chat.base}/${old}`);
  expect(chat.host.textContent).toContain(notFound);
  expect(chat.host.textContent).not.toContain('is archived');
});
