// @vitest-environment happy-dom
import { makeFunctionReference } from 'convex/server';
import { convexToJson, jsonToConvex, type JSONValue } from 'convex/values';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { expect, test, vi } from 'vitest';
import { api } from '../convex/_generated/api';
import { AuthProvider } from '../src/auth';
import { ConvexProvider, ConvexReactClient } from '../src/backend/react';
import { ChatView } from '../src/chat/ChatView';
import { WorkspaceContext } from '../src/shell/workspace';
import { setup, signIn } from './setup';

test('editing a chat message twice renders the final body and exactly one edited marker', async () => {
  const owner = await signIn(setup(), 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Chat' });
  const workspace = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const channelId = workspace.channels.find((channel) => !channel.projectId)!._id;
  await owner.mutation(api.messages.send, { channelId, body: 'First draft' });

  const notice = [{ topic: 'test', tables: ['messages'] }];
  const respond = async (url: string, init: RequestInit) => {
    if (url.endsWith('/api/auth/token')) return Response.json({ user: null });
    const { calls } = JSON.parse(String(init.body)) as { calls: { path: string; kind: string; args: JSONValue }[] };
    const results = [];
    for (const { path, kind, args } of calls) {
      const a = jsonToConvex(args) as Record<string, any>;
      // Answer each call on its own, as the server does (hub/server/handler.ts): one failing call, such as
      // the core-only attachments:limits, must not fail the others in its batch.
      try {
        const value = kind === 'mutation' ? await owner.mutation(makeFunctionReference<'mutation'>(path), a)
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
  const client = new ConvexReactClient('', { realtimeUrl: '', realtimeKey: '' });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const log = () => host.querySelector('[role="log"]')!;
  const textarea = (label: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
  const key = (field: HTMLTextAreaElement, key: string) => field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  const settle = async () => {
    do {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!pending.size) return;
      await Promise.all(pending);
    } while (true);
  };
  const assertMessage = async (body: string, markers: number) => {
    await vi.waitFor(async () => {
      await act(settle);
      expect([...log().querySelectorAll('p')].some(p => p.textContent === body)).toBe(true);
      expect(log().textContent?.match(/\(edited\)/g) ?? []).toHaveLength(markers);
    });
  };
  try {
    await act(() => root.render(createElement(AuthProvider, null,
      createElement(ConvexProvider, { client }, createElement(MemoryRouter, null,
        createElement(WorkspaceContext, { value: workspace }, createElement(ChatView, { channelId })),
      )),
    )));
    await assertMessage('First draft', 0);
    for (const body of ['Second draft', 'Final wording']) {
      await act(() => key(textarea('Message #general'), 'ArrowUp'));
      const edit = textarea('Edit message');
      expect(edit).toBeTruthy();
      await act(() => {
        setText.call(edit, body);
        edit.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('button[aria-label="Save changes"]')!.click();
        await settle();
      });
      await assertMessage(body, 1);
    }
    expect(log().textContent).not.toContain('Second draft');
  } finally {
    await act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
