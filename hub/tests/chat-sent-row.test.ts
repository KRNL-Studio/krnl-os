// @vitest-environment happy-dom
// A message shows the moment it is sent, and the server's copy takes its place a moment later. That swap must not
// close what the person opened on the message in that first second: its "⋯" menu, the delete question, an edit
// (QH-04). An action that needs the server's id says at once that it waits for the message to send, and never acts
// on a thread or a message the person has moved on from. On a phone, the thread is a sheet the phone's Back closes.
// The server's answers come from a hand-written stand-in (tests/chatServer.ts), whose answer to a send is held until
// the test lets it go, so the order is fixed and nothing waits on a clock. Also: a question that mentions no one says
// so from the first moment, and a message that is only a file has no empty text line (F46).
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { chatServer } from './chatServer';

const ui = vi.hoisted(() => ({
  phone: false,
  toasts: [] as { kind: string; text: string; id?: unknown }[],
  dismissed: [] as unknown[],
}));
vi.mock('../src/hooks/use-mobile', () => ({ useIsMobile: () => ui.phone, useMediaQuery: () => ui.phone }));
vi.mock('sonner', () => {
  let n = 0;
  const show = (kind: string) => (text: string, opts?: { id?: unknown }) => {
    const id = opts?.id ?? `toast-${++n}`;
    ui.toasts.push({ kind, text, id });
    return id;
  };
  const toast = Object.assign(show('plain'), {
    success: show('success'),
    error: show('error'),
    warning: show('warning'),
    info: show('info'),
    dismiss: (id: unknown) => void ui.dismissed.push(id),
  });
  return { toast, Toaster: () => null };
});

const { AuthProvider } = await import('../src/auth');
const { ConvexProvider } = await import('../src/backend/react');
const { ChatView } = await import('../src/chat/ChatView');
const { WAITING_TO_SEND } = await import('../src/chat/send');
const { WorkspaceContext } = await import('../src/shell/workspace');

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  ui.phone = false;
  ui.toasts.length = 0;
  ui.dismissed.length = 0;
});

/** ChatView on the stand-in server, signed in as its owner. `entries` is the history it opens with, the last one current. */
async function mount({
  entries,
  seed,
}: { entries?: (s: ReturnType<typeof chatServer>) => string[]; seed?: (s: ReturnType<typeof chatServer>) => void } = {}) {
  const server = chatServer();
  const channelId = server.general;
  seed?.(server);
  server.post(channelId, 'Earlier note');
  server.hold('messages:deliver');
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const where = { path: '', state: null as unknown, navigate: (() => {}) as NavigateFunction };
  const Spy = () => {
    const l = useLocation();
    where.path = l.pathname + l.search;
    where.state = l.state;
    where.navigate = useNavigate();
    return null;
  };
  const history = entries?.(server) ?? ['/chat'];
  await act(() =>
    root.render(
      createElement(AuthProvider, null,
        createElement(ConvexProvider, { client: server.client },
          createElement(MemoryRouter, { initialEntries: history, initialIndex: history.length - 1 },
            createElement(Spy),
            createElement(WorkspaceContext, { value: server.workspace() },
              createElement(Routes, null,
                createElement(Route, { path: '/chat', element: createElement(ChatView, { channelId: channelId as never }) }),
                createElement(Route, { path: '/inbox', element: createElement('p', null, 'Inbox') }),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  const box = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message #general"]')!;
  await vi.waitFor(async () => {
    await server.settle();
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
  // A row has its tools once a pointer is on it.
  const tools = async (text: string) => {
    await act(() => void row(text)!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })));
    return row(text)!.querySelector<HTMLElement>('.msg-tools')!;
  };
  // The copy shown at once is an optimistic value: none left means the server's copy has taken its place.
  const optimistic = () => (server.client as unknown as { overlays: unknown[] }).overlays.length;
  const button = (scope: ParentNode, name: string) =>
    [...scope.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === name || b.getAttribute('aria-label')?.startsWith(name));
  close = async () => {
    server.release();
    await act(() => root.unmount());
    host.remove();
    document.body.innerHTML = '';
    server.close();
  };
  return {
    server,
    channelId,
    host,
    box,
    type,
    key,
    row,
    button,
    where,
    /** Send `text` from the box; its answer is held. */
    send: async (text: string) => {
      await type(box(), text);
      await key(box(), 'Enter');
      await vi.waitFor(() => expect(row(text)).toBeDefined());
      expect(optimistic()).toBe(1);
      // Its write is held: from here only release() lets the server's copy in.
      await vi.waitFor(() => expect(server.heldCount()).toBe(1));
    },
    /** Let the held answers go, and wait for the server's copy to take the row. */
    release: async () => {
      server.release();
      await vi.waitFor(async () => {
        await server.settle();
        expect(optimistic()).toBe(0);
      });
      expect(host.querySelector('[data-sending]')).toBeNull();
    },
    tools,
    /** Open the "⋯" of the message that starts with `text`. */
    openMenu: async (text: string) => {
      const trigger = (await tools(text)).querySelector<HTMLButtonElement>('button[aria-label^="More actions"]')!;
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        trigger.click();
      });
    },
    /** Press a tool over the message that starts with `text`. */
    press: async (text: string, name: string) => {
      const tool = (await tools(text)).querySelector<HTMLButtonElement>(`button[aria-label^="${name}"]`)!;
      await act(async () => tool.click());
    },
    menuItem: (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === name),
    dialog: () => document.querySelector<HTMLElement>('[role="alertdialog"]'),
    threadBox: () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Reply in thread"]'),
    bodies: () => server.bodies(),
  };
}

const waiting = () => ui.toasts.filter((t) => t.text === WAITING_TO_SEND);

test('the delete question opened as a message is sent survives its server copy, and deletes it', async () => {
  const chat = await mount();
  await chat.send('Typo massage');
  await chat.openMenu('Typo massage');
  await act(async () => chat.menuItem('Delete')!.click());
  expect(chat.dialog()?.textContent).toContain('Delete this message?');
  expect(chat.dialog()?.textContent).toContain('Typo massage');

  await chat.release();
  // The same row: the question is still open, about the same message.
  expect(chat.dialog()?.textContent).toContain('Typo massage');
  await act(async () => chat.button(chat.dialog()!, 'Delete')!.click());
  await vi.waitFor(() => expect(chat.bodies()).not.toContain('Typo massage'));
  expect(chat.bodies()).toContain('Earlier note');
});

test('the "⋯" menu opened as a message is sent stays open when its server copy arrives', async () => {
  const chat = await mount();
  await chat.send('Menu while sending');
  await chat.openMenu('Menu while sending');
  expect(chat.menuItem('Delete')).toBeDefined();
  await chat.release();
  expect(chat.menuItem('Delete')).toBeDefined();
  expect(chat.menuItem('Edit')).toBeDefined();
});

test('an edit opened as a message is sent keeps its typing when the server copy arrives, and saves', async () => {
  const chat = await mount();
  await chat.send('Frist draft');
  // Up arrow in the empty box edits the last message, here the one on its way.
  await chat.key(chat.box(), 'ArrowUp');
  const editor = () => chat.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit message"]');
  expect(editor()).not.toBeNull();
  await chat.type(editor()!, 'First draft');
  await chat.release();
  expect(editor()?.value).toBe('First draft');
  await act(async () => chat.host.querySelector<HTMLButtonElement>('button[aria-label="Save changes"]')!.click());
  await vi.waitFor(() => expect(chat.bodies()).toContain('First draft'));
  expect(chat.bodies()).not.toContain('Frist draft');
});

test('a refused edit keeps the words in the editor until a retry saves them', async () => {
  const chat = await mount();
  chat.server.hold('messages:edit');
  await chat.key(chat.box(), 'ArrowUp');
  const editor = () => chat.host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit message"]');
  await chat.type(editor()!, 'Revised note');
  await act(async () => chat.button(chat.host, 'Save changes')!.click());
  await vi.waitFor(() => expect(chat.server.heldCount()).toBe(1));
  const pending = editor()?.value;
  await act(async () => chat.server.fail());
  expect(chat.bodies()).toEqual(['Earlier note']);
  expect(editor()?.value).toBe('Revised note');
  expect(pending).toBe('Revised note');
  expect(chat.host.querySelector('[role="alert"]')?.textContent).toContain('Could not save');
  await act(async () => chat.button(chat.host, 'Try again')!.click());
  await vi.waitFor(async () => {
    await chat.server.settle();
    expect(editor()).toBeNull();
    expect(chat.bodies()).toEqual(['Revised note']);
  });
});

test('"Reply in thread" pressed as a message is sent says it waits, and opens its thread once the server copy arrives', async () => {
  const chat = await mount();
  await chat.send('Thread from here');
  await chat.press('Thread from here', 'Reply in thread');
  // Said at once, not after the wait.
  expect(waiting()).toHaveLength(1);
  expect(chat.threadBox()).toBeNull();
  await chat.release();
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(chat.threadBox()).not.toBeNull();
  });
  expect(chat.threadBox()!.disabled).toBe(false);
  expect(ui.dismissed).toContain(waiting()[0].id);
});

test('a thread waiting for its message does not open over one opened since', async () => {
  let other = '';
  const chat = await mount({
    seed: (s) => {
      other = s.post(s.general, 'Other thread');
      s.post(s.general, 'A reply', { parentId: other });
    },
  });
  await chat.send('Thread from here');
  await chat.press('Thread from here', 'Reply in thread');
  // Before it lands, the person opens another thread.
  await act(async () => chat.row('Other thread')!.querySelector<HTMLButtonElement>('[data-replies]')!.click());
  expect(chat.where.path).toBe(`/chat?m=${other}`);
  await chat.release();
  await chat.server.settle();
  expect(chat.where.path).toBe(`/chat?m=${other}`);
});

test('messages chosen to delete together, one of them still on its way, are all deleted', async () => {
  const chat = await mount();
  await chat.send('Pick me too');
  await chat.openMenu('Pick me too');
  await act(async () => chat.menuItem('Select')!.click());
  const tick = chat.row('Earlier note')!.querySelector<HTMLElement>('[role="checkbox"]')!;
  await act(async () => tick.click());
  const bar = document.querySelector<HTMLElement>('[role="toolbar"][aria-label="Selected messages"]')!;
  expect(bar.textContent).toContain('2 selected');
  await act(async () => chat.button(bar, 'Delete')!.click());
  expect(chat.dialog()?.textContent).toContain('Delete 2 messages?');
  await act(async () => chat.button(chat.dialog()!, 'Delete')!.click());
  // One of them has no id on the server yet: the question says so.
  expect(chat.dialog()?.textContent).toContain(WAITING_TO_SEND);
  await chat.release();
  await vi.waitFor(() => {
    expect(chat.bodies()).not.toContain('Pick me too');
    expect(chat.bodies()).not.toContain('Earlier note');
  });
});

test('the delete question waiting for its message to send says so, and can still be cancelled', async () => {
  const chat = await mount();
  await chat.send('Not this one');
  await chat.openMenu('Not this one');
  await act(async () => chat.menuItem('Delete')!.click());
  await act(async () => chat.button(chat.dialog()!, 'Delete')!.click());
  expect(chat.dialog()!.querySelector('[role="status"]')?.textContent).toBe(WAITING_TO_SEND);
  // It only waits so far: the button says so, not that it is working.
  expect(chat.button(chat.dialog()!, 'Waiting…')?.disabled).toBe(true);
  const cancel = chat.button(chat.dialog()!, 'Cancel')!;
  expect(cancel.disabled).toBe(false);
  await act(async () => cancel.click());
  await chat.release();
  await chat.server.settle();
  // Cancelled before it landed: it stays.
  expect(chat.bodies()).toContain('Not this one');
  expect(chat.server.calls).not.toContain('messages:remove');
});

test('a delete question cancelled while it waits does not stop a later one from waiting, or from being cancelled', async () => {
  const chat = await mount();
  await chat.send('First pick');
  await chat.type(chat.box(), 'Second pick');
  await chat.key(chat.box(), 'Enter');
  await vi.waitFor(() => expect(chat.row('Second pick')).toBeDefined());
  await chat.openMenu('First pick');
  await act(async () => chat.menuItem('Select')!.click());
  const bar = () => document.querySelector<HTMLElement>('[role="toolbar"][aria-label="Selected messages"]')!;
  const status = () => chat.dialog()?.querySelector('[role="status"]')?.textContent;
  // The first try waits for "First pick" alone, and is cancelled.
  await act(async () => chat.button(bar(), 'Delete')!.click());
  await act(async () => chat.button(chat.dialog()!, 'Delete')!.click());
  expect(status()).toBe(WAITING_TO_SEND);
  await act(async () => chat.button(chat.dialog()!, 'Cancel')!.click());
  // The second try takes both, so it still waits once "First pick" has landed.
  await act(async () => chat.row('Second pick')!.querySelector<HTMLElement>('[role="checkbox"]')!.click());
  await act(async () => chat.button(bar(), 'Delete')!.click());
  await act(async () => chat.button(chat.dialog()!, 'Delete')!.click());
  expect(status()).toBe(WAITING_TO_SEND);
  // "First pick" lands. The client has its id from the answer; its row may still wait for a refresh held with the
  // second send. Everything after the answer is promise work, which a turn of the event loop lets finish.
  chat.server.releaseFirst();
  await vi.waitFor(() => expect(chat.bodies()).toContain('First pick'));
  await chat.server.settle();
  expect(status()).toBe(WAITING_TO_SEND);
  expect(chat.button(chat.dialog()!, 'Cancel')!.disabled).toBe(false);
  await act(async () => chat.button(chat.dialog()!, 'Cancel')!.click());
  await chat.release();
  expect(chat.bodies()).toEqual(expect.arrayContaining(['First pick', 'Second pick']));
  expect(chat.server.calls).not.toContain('messages:removeMany');
});

test('"Mark answered" on a question still on its way says it waits, then marks it once it lands', async () => {
  const chat = await mount();
  await act(async () => chat.host.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')!.click());
  await chat.send('Who has the keys?');
  await chat.press('Who has the keys?', 'Mark answered');
  expect(waiting()).toHaveLength(1);
  expect(chat.server.calls).not.toContain('messages:resolve');
  await chat.release();
  await vi.waitFor(() => expect(chat.server.messages.find((m) => m.body === 'Who has the keys?')?.resolved).toBe(true));
  expect(ui.dismissed).toContain(waiting()[0].id);
});

test('an action waiting on a send that fails adds no second toast, and does nothing', async () => {
  const chat = await mount();
  await act(async () => chat.host.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')!.click());
  await chat.send('Who has the keys?');
  await chat.press('Who has the keys?', 'Mark answered');
  chat.server.fail();
  await vi.waitFor(async () => {
    await chat.server.settle();
    expect(chat.row('Who has the keys?')).toBeUndefined();
  });
  // The send's own failure is the one toast.
  expect(ui.toasts.filter((t) => t.kind === 'error')).toHaveLength(1);
  expect(ui.dismissed).toContain(waiting()[0].id);
  expect(chat.server.calls).not.toContain('messages:resolve');
});

test('only the message under the pointer draws its tools, so a long feed stays light', async () => {
  const chat = await mount({ seed: (s) => void s.post(s.general, 'Before it') });
  const drawn = () => [...chat.host.querySelectorAll('.msg-tools')].map((el) => el.closest('[data-message]')?.textContent);
  expect(drawn()).toEqual([]);
  await chat.tools('Earlier note');
  expect(drawn()).toEqual([expect.stringContaining('Earlier note')]);
  await chat.tools('Before it');
  expect(drawn()).toEqual([expect.stringContaining('Before it')]);
});

test('a question that mentions no one says so from the moment it is sent, not only once the server answers', async () => {
  const chat = await mount();
  await act(async () => chat.host.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')!.click());
  await chat.send('Who has the keys?');
  const tags = () => chat.row('Who has the keys?')!.querySelector('.msg-marks')?.textContent;
  expect(tags()).toContain('No one mentioned');
  expect(tags()).not.toContain('Needs a reply');
  await chat.release();
  expect(tags()).toContain('No one mentioned');
});

test('a message that is only a file has no empty text line above the file (F46)', async () => {
  const chat = await mount();
  chat.server.editPage((page) => {
    for (const r of page) {
      if (r.message.body !== 'FILE ONLY') continue;
      r.message.body = '';
      r.message.files = [{ storageId: 'kg2file', name: 'venue-plan.pdf', size: 2048, contentType: 'application/pdf' }];
    }
  });
  chat.server.post(chat.channelId, 'FILE ONLY');
  await chat.send('Nudge');
  await chat.release();
  const file = chat.row('venue-plan.pdf');
  expect(file).toBeDefined();
  expect(file!.querySelector('.prose-chat')).toBeNull();
  // A message with text still has its text.
  expect(chat.row('Earlier note')!.querySelector('.prose-chat')?.textContent).toBe('Earlier note');
});

test('on a phone the thread is a step in the history: Back returns to the channel', async () => {
  ui.phone = true;
  const chat = await mount({ entries: () => ['/inbox', '/chat'] });
  await chat.press('Earlier note', 'Reply in thread');
  expect(chat.where.path).toMatch(/^\/chat\?m=/);
  expect(chat.threadBox()).not.toBeNull();
  // The phone's Back.
  await act(async () => void chat.where.navigate(-1));
  expect(chat.where.path).toBe('/chat');
  expect(chat.threadBox()).toBeNull();

  // The sheet's own Back goes the same way, so the phone's Back after it leaves the channel.
  await chat.press('Earlier note', 'Reply in thread');
  await act(async () => chat.button(document, 'Back to channel')!.click());
  expect(chat.where.path).toBe('/chat');
  await act(async () => void chat.where.navigate(-1));
  expect(chat.where.path).toBe('/inbox');
});

test('on a phone a link straight to a thread opens it, and Back leaves the way it came', async () => {
  ui.phone = true;
  const chat = await mount({ entries: (s) => ['/inbox', `/chat?m=${s.messages[0]._id}`] });
  await vi.waitFor(() => expect(chat.threadBox()).not.toBeNull());
  await act(async () => chat.button(document, 'Back to channel')!.click());
  expect(chat.where.path).toBe('/chat');
  await act(async () => void chat.where.navigate(-1));
  expect(chat.where.path).toBe('/inbox');
});

test('on a computer a thread opens beside the channel and adds nothing to the history', async () => {
  const chat = await mount({ entries: () => ['/inbox', '/chat'] });
  await chat.press('Earlier note', 'Reply in thread');
  expect(chat.where.path).toMatch(/^\/chat\?m=/);
  expect(chat.where.state).toBeNull();
  await act(async () => void chat.where.navigate(-1));
  expect(chat.where.path).toBe('/inbox');
});

test('the asker can withdraw the request beside its message and only then edit', async () => {
  const text = 'Check the launch plan';
  const chat = await mount({
    seed: (s) => {
      const messageId = s.post(s.general, text);
      s.requests.push({ _id: 'request', messageId, owner: 'Sam', agent: 'Scout', mine: true });
    },
  });
  const row = chat.row(text)!;
  expect(row.textContent).toContain('Waiting for Sam to send your request to Scout');
  expect(chat.row('Earlier note')?.textContent).not.toContain('Withdraw');
  await chat.openMenu(text);
  expect(chat.menuItem('Edit')).toBeUndefined();
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await act(async () => chat.button(row, 'Withdraw')!.click());
  await chat.server.settle();
  expect(chat.server.requests).toHaveLength(0);
  expect(row.textContent).not.toContain('Withdraw');
  await chat.openMenu(text);
  expect(chat.menuItem('Edit')).toBeDefined();
});
