// @vitest-environment happy-dom
// A message shows the moment it is sent, and the server's copy takes its place a moment later. That swap must not
// close what the person opened on the message in that first second: its "⋯" menu, the delete question, an edit
// (QH-04). The server's answer is held here until the test lets it go, so the order is fixed and nothing waits on a
// clock. Also: a question that mentions no one says so from the first moment, and a message that is only a file has
// no empty text line (F46).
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
  const held: (() => void)[] = [];
  const respond = async (init: RequestInit, hold: boolean) => {
    const { calls } = JSON.parse(String(init.body)) as { calls: { path: string; kind: string; args: JSONValue }[] };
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
    if (hold) await new Promise<void>((resolve) => held.push(resolve));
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

test('the "⋯" menu opened as a message is sent stays open when its server copy arrives', async () => {
  const chat = await mount();
  try {
    await chat.send('Menu while sending');
    await chat.openMenu('Menu while sending');
    expect(chat.menuItem('Delete')).toBeDefined();
    await chat.release();
    expect(chat.menuItem('Delete')).toBeDefined();
    expect(chat.menuItem('Edit')).toBeDefined();
  } finally {
    await chat.close();
  }
});

test('an edit opened as a message is sent keeps its typing when the server copy arrives, and saves', async () => {
  const chat = await mount();
  try {
    await chat.send('Frist draft');
    // Up arrow in the empty box edits the last message, here the one on its way.
    await chat.key(chat.box(), 'ArrowUp');
    const editor = () => chat.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit message"]');
    expect(editor()).not.toBeNull();
    await chat.type(editor()!, 'First draft');
    await chat.release();
    expect(editor()?.value).toBe('First draft');
    await act(async () => chat.host.querySelector<HTMLButtonElement>('button[aria-label="Save changes"]')!.click());
    await vi.waitFor(async () => expect(await chat.bodies()).toContain('First draft'));
    expect(await chat.bodies()).not.toContain('Frist draft');
  } finally {
    await chat.close();
  }
});

test('"Reply in thread" pressed as a message is sent opens its thread once the server copy arrives', async () => {
  const chat = await mount();
  try {
    await chat.send('Thread from here');
    const reply = chat.row('Thread from here')!.querySelector<HTMLButtonElement>('.message-hover-actions button[aria-label^="Reply in thread"]')!;
    await act(async () => reply.click());
    await chat.release();
    const box = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply in thread"]');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(box()).not.toBeNull();
    });
    expect(box()!.disabled).toBe(false);
  } finally {
    await chat.close();
  }
});

test('messages chosen to delete together, one of them still on its way, are all deleted', async () => {
  const chat = await mount();
  try {
    await chat.send('Pick me too');
    await chat.openMenu('Pick me too');
    await act(async () => chat.menuItem('Select')!.click());
    const tick = chat.row('Earlier note')!.querySelector<HTMLElement>('[role="checkbox"]')!;
    await act(async () => tick.click());
    const bar = document.querySelector<HTMLElement>('[role="toolbar"][aria-label="Selected messages"]')!;
    expect(bar.textContent).toContain('2 selected');
    const del = [...bar.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('Delete') || b.getAttribute('aria-label') === 'Delete')!;
    await act(async () => del.click());
    expect(chat.dialog()?.textContent).toContain('Delete 2 messages?');
    const confirm = [...chat.dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Delete')!;
    await act(async () => confirm.click());
    await chat.release();
    await vi.waitFor(async () => {
      const left = await chat.bodies();
      expect(left).not.toContain('Pick me too');
      expect(left).not.toContain('Earlier note');
    });
  } finally {
    await chat.close();
  }
});

test('the chat page knows when its feed has scrolled, for the header hairline (spec 3.3)', async () => {
  const chat = await mount(undefined, [{ label: 'Chat' }]);
  try {
    const page = () => chat.host.querySelector<HTMLElement>('[data-chat]')!;
    const feed = chat.host.querySelector<HTMLElement>('[role="log"]')!;
    expect(page().hasAttribute('data-feed-scrolled')).toBe(false);
    // happy-dom lays nothing out, so the feed is told how far it has scrolled.
    const scrollTo = (top: number) =>
      act(async () => {
        Object.defineProperty(feed, 'scrollTop', { configurable: true, get: () => top, set: () => {} });
        feed.dispatchEvent(new Event('scroll'));
      });
    await scrollTo(120);
    expect(page().hasAttribute('data-feed-scrolled')).toBe(true);
    await scrollTo(0);
    expect(page().hasAttribute('data-feed-scrolled')).toBe(false);
  } finally {
    await chat.close();
  }
});

test('a question that mentions no one says so from the moment it is sent, not only once the server answers', async () => {
  const chat = await mount();
  try {
    await act(async () => chat.host.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')!.click());
    await chat.send('Who has the keys?');
    const tags = () => chat.row('Who has the keys?')!.querySelector('.message-tags')?.textContent;
    expect(tags()).toContain('No one mentioned');
    expect(tags()).not.toContain('Needs a reply');
    await chat.release();
    expect(tags()).toContain('No one mentioned');
  } finally {
    await chat.close();
  }
});

test('a message that is only a file has no empty text line above the file (F46)', async () => {
  const chat = await mount((page) => {
    for (const r of page) {
      if (r.message.body !== 'FILE ONLY') continue;
      r.message.body = '';
      r.message.files = [{ storageId: 'kg2file', name: 'venue-plan.pdf', size: 2048, contentType: 'application/pdf' }];
    }
  });
  try {
    await chat.owner.mutation(api.messages.send, { channelId: chat.channelId, body: 'FILE ONLY' });
    await chat.send('Nudge');
    await chat.release();
    const file = chat.row('venue-plan.pdf');
    expect(file).toBeDefined();
    expect(file!.querySelector('.prose-chat')).toBeNull();
    // A message with text still has its text.
    expect(chat.row('Earlier note')!.querySelector('.prose-chat')?.textContent).toBe('Earlier note');
  } finally {
    await chat.close();
  }
});
