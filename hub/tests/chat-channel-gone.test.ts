// @vitest-environment happy-dom
// A link to a channel that is not here (deleted, archived, never was) shows Not found with no box to type in (spec
// 3.18). It used to open the project's main chat, where a message meant for the lost channel then landed (QH-03).
// When the channel goes while someone is typing in it, what they typed is shown to copy, not posted elsewhere.
import { makeFunctionReference } from 'convex/server';
import { convexToJson, jsonToConvex, type JSONValue } from 'convex/values';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, test, vi } from 'vitest';
import { api } from '../convex/_generated/api';
import { AuthProvider } from '../src/auth';
import { ConvexProvider, ConvexReactClient } from '../src/backend/react';
import { ProjectChat } from '../src/chat/ChatPage';
import { WorkspaceContext, type WorkspaceData } from '../src/shell/workspace';
import { setup, signIn } from './setup';

test('a link to a missing channel is Not found with no composer, and a deleted channel keeps what was typed in it', async () => {
  const owner = await signIn(setup(), 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Chat' });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Website relaunch' });
  const designId = await owner.mutation(api.channels.create, { workspaceId, projectId, name: 'design' });
  let workspace: WorkspaceData = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const general = workspace.channels.find((c) => c.projectId === projectId && c.name === 'general')!;
  await owner.mutation(api.messages.send, { channelId: general._id, body: 'Project chat says hello' });

  const notice = [{ topic: 'test', tables: ['messages', 'channels'] }];
  const respond = async (url: string, init: RequestInit) => {
    if (url.endsWith('/api/auth/token')) return Response.json({ user: null });
    const { calls } = JSON.parse(String(init.body)) as { calls: { path: string; kind: string; args: JSONValue }[] };
    const results = [];
    for (const { path, kind, args } of calls) {
      const a = jsonToConvex(args) as Record<string, any>;
      try {
        const value =
          kind === 'mutation'
            ? await owner.mutation(makeFunctionReference<'mutation'>(path), a)
            : await owner.query(makeFunctionReference<'query'>(path), a);
        results.push({ status: 'success', value: convexToJson(value), deps: notice, writes: notice });
      } catch (error) {
        results.push({ status: 'error', errorMessage: error instanceof Error ? error.message : String(error) });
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
  localStorage.clear();
  const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const settle = async () => {
    do {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!pending.size) return;
      await Promise.all(pending);
    } while (true);
  };
  const render = (path: string) =>
    act(() =>
      root.render(
        createElement(AuthProvider, null,
          createElement(ConvexProvider, { client },
            createElement(MemoryRouter, { initialEntries: [path], key: path },
              createElement(WorkspaceContext, { value: workspace },
                createElement(Routes, null,
                  createElement(Route, { path: '/w/:workspaceId/p/:projectId/chat/:channelId?', element: createElement(ProjectChat) }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  const base = `/w/${workspaceId}/p/${projectId}/chat`;
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea');
  const notFound = 'This channel does not exist or was deleted';
  try {
    // A made-up channel: Not found, the way back to the project's chat, and nowhere to type.
    await render(`${base}/kd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa`);
    await act(settle);
    expect(host.textContent).toContain(notFound);
    expect(host.textContent).not.toContain('Project chat says hello');
    expect(box()).toBeNull();
    expect(host.querySelector<HTMLAnchorElement>('[data-slot="not-found"] a')?.getAttribute('href')).toBe(base);

    // The project's chat with no channel named still opens its #general.
    await render(base);
    await vi.waitFor(async () => {
      await act(settle);
      expect(host.textContent).toContain('Project chat says hello');
    });

    // Typing in #design when someone deletes it.
    await render(`${base}/${designId}`);
    await vi.waitFor(async () => {
      await act(settle);
      expect(box()?.disabled).toBe(false);
    });
    const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(() => {
      setText.call(box()!, 'Half written for design');
      box()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await owner.mutation(api.channels.remove, { channelId: designId, confirm: '#design' });
    workspace = (await owner.query(api.workspaces.get, { workspaceId }))!;
    await render(`${base}/${designId}`);
    await act(settle);
    expect(host.textContent).toContain(notFound);
    expect(box()).toBeNull();
    const kept = host.querySelector('[data-unsent-draft]');
    expect(kept?.textContent).toContain('Half written for design');
    expect(kept?.textContent).toContain('It was not posted anywhere');
    // Nothing reached the project's chat.
    const sent = await owner.query(api.messages.list, { channelId: general._id, paginationOpts: { numItems: 20, cursor: null } });
    expect(sent.page.map((r) => r.message.body)).toEqual(['Project chat says hello']);

    // Let it go: it is gone from this device too.
    const discard = [...kept!.querySelectorAll('button')].find((b) => b.textContent === 'Discard')!;
    await act(async () => discard.click());
    expect(host.querySelector('[data-unsent-draft]')).toBeNull();
    expect(localStorage.length).toBe(0);
  } finally {
    await act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});
