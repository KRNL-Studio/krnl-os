// @vitest-environment happy-dom
// One end-to-end run of a message being sent, on the legacy engine: the row shown at once and the server's copy are
// one row, so the delete question opened in that first second survives the swap and deletes the right message (QH-04).
// It proves what the stand-in in tests/chatServer.ts cannot: that the real `messages:deliver` answers with the id the
// browser lands the row under, and that the real list then holds the server's copy. The rest of the browser's side is
// tested on the stand-in in tests/chat-sent-row.test.ts, so it outlives the legacy backend.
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

type Owner = Awaited<ReturnType<typeof signIn>>;

/** ChatView on the real engine, with each send's answer held until `release()`. `edit` changes a page of messages
 *  on its way to the page, for a shape today's backend cannot store (a message that is only a file). `trail` gives it
 *  the page's own header, as a route does. */
async function mount(edit?: (page: { message: Record<string, unknown> }[]) => void, trail?: { label: string }[]) {
  const owner: Owner = await signIn(setup(), 'Rohit');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Chat' });
  const workspace = (await owner.query(api.workspaces.get, { workspaceId }))!;
  const channelId = workspace.channels.find((c) => !c.projectId)!._id;
  await owner.mutation(api.messages.send, { channelId, body: 'Earlier note' });

  const notice = [{ topic: 'test', tables: ['messages'] }];
  const held: ((lost?: boolean) => void)[] = [];
  const deliveries: string[] = [];
  const respond = async (init: RequestInit, hold: boolean) => {
    const { calls } = JSON.parse(String(init.body)) as { calls: { path: string; kind: string; args: JSONValue; opId: string }[] };
    if (hold) deliveries.push(calls[0].opId);
    const results = [];
    for (const { path, kind, args } of calls) {
      const a = jsonToConvex(args) as Record<string, any>;
      try {
        const value =
          kind === 'mutation'
            ? await owner.mutation(makeFunctionReference<'mutation'>(path), a)
            : await owner.query(makeFunctionReference<'query'>(path), a);
        if (path === 'messages:list' && edit) edit((value as { page: { message: Record<string, unknown> }[] }).page);
        results.push({ status: 'success', value: convexToJson(value), deps: notice, writes: notice });
      } catch (error) {
        results.push({ status: 'error', errorMessage: error instanceof Error ? error.message : String(error) });
      }
    }
    // The send is saved, but its answer waits.
    if (hold && await new Promise<boolean | undefined>((resolve) => held.push(resolve))) return Response.error();
    return Response.json({ results });
  };
  const pending = new Set<Promise<Response>>();
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/api/auth/token')) return Promise.resolve(Response.json({ user: null }));
    const hold = String(init.body).includes('"messages:deliver"');
    const response = respond(init, hold);
    if (hold) return response;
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
  const settle = async () => {
    do {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!pending.size) return;
      await Promise.all(pending);
    } while (true);
  };
  await act(() =>
    root.render(
      createElement(AuthProvider, null,
        createElement(ConvexProvider, { client },
          createElement(MemoryRouter, null, createElement(WorkspaceContext, { value: workspace }, createElement(ChatView, { channelId, trail }))),
        ),
      ),
    ),
  );
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message #general"]')!;
  await vi.waitFor(async () => {
    await act(settle);
    expect(host.querySelector('[role="log"]')?.textContent).toContain('Earlier note');
    expect(box().disabled).toBe(false);
  });
  const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  const type = (field: HTMLTextAreaElement, text: string) =>
    act(() => {
      setText.call(field, text);
      field.setSelectionRange(text.length, text.length);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const key = (field: HTMLTextAreaElement, key: string) => act(() => void field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
  const row = (text: string) => [...host.querySelectorAll<HTMLElement>('[data-message]')].find((m) => m.textContent?.includes(text));
  // The copy shown at once is an optimistic value: none left means the server's copy has taken its place.
  const optimistic = () => (client as unknown as { overlays: unknown[] }).overlays.length;
  return {
    owner,
    channelId,
    host,
    deliveries,
    heldCount: () => held.length,
    loseAnswer: () => held.shift()!(true),
    box,
    type,
    key,
    row,
    /** Send `text` from the box; its answer is held. */
    send: async (text: string) => {
      await type(box(), text);
      await key(box(), 'Enter');
      await vi.waitFor(() => expect(row(text)).toBeDefined());
      expect(optimistic()).toBe(1);
      // Saved on the server, its answer held: from here only release() lets the server's copy in.
      await vi.waitFor(() => expect(held.length).toBe(1));
    },
    /** Let the held answers go, and wait for the server's copy to take the row. */
    release: async () => {
      for (const go of held.splice(0)) go();
      await vi.waitFor(async () => {
        await act(settle);
        expect(optimistic()).toBe(0);
      });
      expect(host.querySelector('[data-sending]')).toBeNull();
    },
    /** Open the hover bar's "⋯" of the message that starts with `text`. */
    openMenu: async (text: string) => {
      const trigger = row(text)!.querySelector<HTMLButtonElement>('.message-hover-actions button[aria-label^="More actions"]')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        trigger.click();
      });
    },
    menuItem: (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === name),
    dialog: () => document.querySelector<HTMLElement>('[role="alertdialog"]'),
    bodies: async () =>
      (await owner.query(api.messages.list, { channelId, paginationOpts: { numItems: 20, cursor: null } })).page.map((r) => r.message.body),
    close: async () => {
      for (const go of held.splice(0)) go();
      await act(() => root.unmount());
      host.remove();
      document.body.innerHTML = '';
      vi.unstubAllGlobals();
    },
  };
}

test('a manual retry after the answer was lost posts once, even without a transport receipt', async () => {
  const chat = await mount();
  try {
    await chat.send('Booked the hall');
    expect(await chat.bodies()).toEqual(['Booked the hall', 'Earlier note']);
    await act(async () => chat.loseAnswer());
    expect(chat.box().value).toBe('Booked the hall');
    await chat.key(chat.box(), 'Enter');
    await vi.waitFor(() => expect(chat.heldCount()).toBe(1));
    await chat.release();
    expect(await chat.bodies()).toEqual(['Booked the hall', 'Earlier note']);
    expect(chat.deliveries[1]).toBe(chat.deliveries[0]);
  } finally {
    await chat.close();
  }
});

test('the delete question opened as a message is sent survives its server copy, and deletes it', async () => {
  const chat = await mount();
  try {
    await chat.send('Typo massage');
    await chat.openMenu('Typo massage');
    await act(async () => chat.menuItem('Delete')!.click());
    expect(chat.dialog()?.textContent).toContain('Delete this message?');
    expect(chat.dialog()?.textContent).toContain('Typo massage');

    await chat.release();
    // The same row: the question is still open, about the same message.
    expect(chat.dialog()?.textContent).toContain('Typo massage');
    const confirm = [...chat.dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Delete')!;
    await act(async () => confirm.click());
    await vi.waitFor(async () => expect(await chat.bodies()).not.toContain('Typo massage'));
    expect(await chat.bodies()).toContain('Earlier note');
  } finally {
    await chat.close();
  }
});
