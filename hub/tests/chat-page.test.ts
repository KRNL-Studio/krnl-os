// @vitest-environment happy-dom
// A channel opens with its name and topic, and the list of channels and threads beside it. A project with one channel is only that
// conversation, under the project's name.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, test, vi } from 'vitest';
import { api } from '../shared/api';
import { AuthProvider } from '../src/auth';
import { ConvexProvider, ConvexReactClient } from '../src/backend/react';
import { ProjectChat, WorkspaceChat } from '../src/chat/ChatPage';
import { WorkspaceContext } from '../src/shell/workspace';
import { setup, signIn } from './setup';

test('a channel introduces itself and a project chat uses the project name', async () => {
  const t = setup();
  const owner = await signIn(t, 'Rohan');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Chat page' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Website relaunch' });
  const workspace = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const general = workspace.channels.find((c) => !c.projectId && c.name === 'general')!;
  const projectGeneral = workspace.channels.find((c) => c.projectId === projectId && c.name === 'general')!;
  const root = await owner.mutation(api.messages.send, { channelId: general._id, body: 'Pricing table is on staging' });
  await owner.mutation(api.messages.send, { channelId: general._id, parentId: root, body: 'Looks good' });

  const respond = async (url: string, init: RequestInit) => {
    if (url.endsWith('/api/auth/token')) return Response.json({ user: null });
    return Response.json({ results: await t.batch(JSON.parse(String(init.body)).calls) });
  };
  const pending = new Set<Promise<Response>>();
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const response = respond(url, init);
    pending.add(response);
    const done = () => pending.delete(response);
    void response.then(done, done);
    return response;
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
  const host = document.createElement('div');
  document.body.append(host);
  const rootEl = createRoot(host);
  const settle = async () => {
    do {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!pending.size) return;
      await Promise.all(pending);
    } while (true);
  };
  const render = (path: string) =>
    act(() =>
      rootEl.render(
        createElement(AuthProvider, null,
          createElement(ConvexProvider, { client },
            createElement(MemoryRouter, { initialEntries: [path], key: path },
              createElement(WorkspaceContext, { value: workspace },
                createElement(Routes, null,
                  createElement(Route, { path: '/w/:workspaceId/chat/:channelId', element: createElement(WorkspaceChat) }),
                  createElement(Route, { path: '/w/:workspaceId/p/:projectId/chat/:channelId?', element: createElement(ProjectChat) }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  try {
    await render(`/w/${workspaceId}/chat/${general._id}`);
    await vi.waitFor(async () => {
      await act(settle);
      expect(host.querySelector('[role="log"]')?.textContent).toContain('Pricing table is on staging');
    });
    // One heading, in the bar. The big name at the start of the channel says it again for the eye only.
    expect([...host.querySelectorAll('h1')].map((h) => h.textContent)).toEqual(['general']);
    const start = host.querySelector('[role="log"] .feed-start');
    expect(start?.querySelector('[aria-hidden]')?.textContent).toBe('general');
    expect(start?.textContent).toContain(general.topic);
    // The list beside it holds the channels and the threads, so the bar has no menu of threads.
    const index = host.querySelector('.shell-index');
    expect(index?.querySelector('.index-title')?.textContent).toBe('Chat');
    expect(index?.textContent).toContain('general');
    expect(index?.textContent).toMatch(/Pricing table is on staging.*Rohan, 1 reply/);
    expect(host.querySelector('[data-threads]')).toBeNull();
    expect(host.textContent).not.toMatch(/Loading…|Enter to send/);
    expect(host.querySelector('textarea')?.getAttribute('aria-label')).toBe('Message #general');

    await render(`/w/${workspaceId}/p/${projectId}/chat/${projectGeneral._id}`);
    await vi.waitFor(async () => {
      await act(settle);
      expect(host.textContent).toContain('No messages yet');
    });
    // A project with one channel is only the conversation, with no list beside it.
    expect(host.querySelector('.shell-index')).toBeNull();
    // Its #general is the project's chat: the composer and the feed go by the project's name, not a second #general.
    expect(host.querySelector('textarea')?.getAttribute('aria-label')).toBe('Message Website relaunch');
    expect(host.querySelector('[role="log"]')?.getAttribute('aria-label')).toBe('Messages in Website relaunch');
    expect(host.innerHTML).not.toContain('#general');
    // It has no threads to list yet. With one, its bar holds them, as no list does.
    expect(host.querySelector('[data-threads]')).toBeNull();
    const asked = await owner.mutation(api.messages.send, { channelId: projectGeneral._id, body: 'Who signs off the copy?' });
    await owner.mutation(api.messages.send, { channelId: projectGeneral._id, parentId: asked, body: 'I do' });
    await act(async () => {
      client.refreshEach(api.messages.list);
      client.refreshEach(api.messages.threads);
    });
    await vi.waitFor(async () => {
      await act(settle);
      expect(host.querySelector('[data-threads]')?.getAttribute('aria-label')).toBe('Threads, 1');
    });
  } finally {
    await act(() => rootEl.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
