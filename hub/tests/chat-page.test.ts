// @vitest-environment happy-dom
// The chat page as the spec draws it (docs/design/kernel-ui-spec.md 7, Chat): the channel's name once, in the trail;
// no second row of tabs, no "start of the channel" title and no composer hint line; a Threads control once a message
// has replies; and a project's #general read as "Project / Chat", never a second "# general".
import { makeFunctionReference } from 'convex/server';
import { convexToJson, jsonToConvex, type JSONValue } from 'convex/values';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, test, vi } from 'vitest';
import { api } from '../convex/_generated/api';
import { AuthProvider } from '../src/auth';
import { ConvexProvider, ConvexReactClient } from '../src/backend/react';
import { ProjectChat, WorkspaceChat } from '../src/chat/ChatPage';
import { WorkspaceContext } from '../src/shell/workspace';
import { setup, signIn } from './setup';

test('a channel says its name once, and a project chat is "Project / Chat"', async () => {
  const owner = await signIn(setup(), 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Chat page' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Website relaunch' });
  const workspace = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const general = workspace.channels.find((c) => !c.projectId && c.name === 'general')!;
  const projectGeneral = workspace.channels.find((c) => c.projectId === projectId && c.name === 'general')!;
  const root = await owner.mutation(api.messages.send, { channelId: general._id, body: 'Pricing table is on staging' });
  await owner.mutation(api.messages.send, { channelId: general._id, parentId: root, body: 'Looks good' });

  const notice = [{ topic: 'test', tables: ['messages'] }];
  const respond = async (url: string, init: RequestInit) => {
    if (url.endsWith('/api/auth/token')) return Response.json({ user: null });
    const { calls } = JSON.parse(String(init.body)) as { calls: { path: string; kind: string; args: JSONValue }[] };
    const results = [];
    for (const { path, kind, args } of calls) {
      const a = jsonToConvex(args) as Record<string, any>;
      // Each call answers on its own, as hub/server/handler.ts does: a function this backend lacks
      // (attachments:limits) fails alone and leaves the rest of the batch alone.
      try {
        const value = kind === 'mutation' ? await owner.mutation(makeFunctionReference<'mutation'>(path), a) : await owner.query(makeFunctionReference<'query'>(path), a);
        results.push({ status: 'success', value: convexToJson(value), deps: notice, writes: notice });
      } catch (e) {
        results.push({ status: 'error', errorMessage: e instanceof Error ? e.message : String(e) });
      }
    }
    return Response.json({ results });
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
  const trail = () => [...host.querySelectorAll('[data-slot=breadcrumb] ol li')].map((li) => li.textContent?.replace(/^\s*\/\s*/, '').trim());
  try {
    await render(`/w/${workspaceId}/chat/${general._id}`);
    await vi.waitFor(async () => {
      await act(settle);
      expect(host.querySelector('[role="log"]')?.textContent).toContain('Pricing table is on staging');
    });
    expect(trail()).toEqual(['general']);
    // The name shows once: no tab row, no start-of-channel title, no "is quiet".
    expect(host.querySelectorAll('nav[aria-label="Channels"]')).toHaveLength(0);
    expect(host.textContent).not.toContain('#general');
    expect(host.textContent).not.toContain('start of the channel');
    expect(host.textContent).not.toMatch(/Loading…|Enter to send/);
    expect(host.querySelector('[data-threads]')?.getAttribute('aria-label')).toBe('Threads, 1');
    expect(host.querySelector('textarea')?.getAttribute('aria-label')).toBe('Message #general');
    // This backend has no attachments:limits, so the composer offers no paperclip.
    expect(host.querySelector('[aria-label="Attach files"]')).toBeNull();

    await render(`/w/${workspaceId}/p/${projectId}/chat/${projectGeneral._id}`);
    await vi.waitFor(async () => {
      await act(settle);
      expect(host.textContent).toContain('No messages yet');
    });
    expect(trail()).toEqual(['Website relaunch', 'Chat']);
    // Its #general is the project's chat: the composer and the feed go by the project's name, not a second #general.
    expect(host.querySelector('textarea')?.getAttribute('aria-label')).toBe('Message Website relaunch');
    expect(host.querySelector('[role="log"]')?.getAttribute('aria-label')).toBe('Messages in Website relaunch');
    expect(host.innerHTML).not.toContain('#general');
    expect(host.querySelector('[data-threads]')).toBeNull();
  } finally {
    await act(() => rootEl.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
