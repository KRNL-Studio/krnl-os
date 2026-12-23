// @vitest-environment happy-dom
// A half-written chat message is kept on this device (src/chat/drafts.ts), as a page keeps its unsaved typing: a
// reload brings it back to the box it was typed in, and to no other channel, thread, workspace, home or person.
// Sending clears it; a send that fails keeps it. Asking a question that mentions no one says so in the box.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// As in a browser that does not size a field to its words, so the box measures itself.
vi.mock('../src/lib/fieldSizing', () => ({ SIZED: false }));
vi.mock('../src/backend/react', () => ({
  // Ids shaped like the server's: a mention token only takes ids of 10 or more letters and digits.
  useQuery: () => [
    { id: 'kd7asha00000000001', name: 'Asha', kind: 'human' },
    { id: 'kd7bilal0000000002', name: 'Bilal', kind: 'human' },
  ],
}));
vi.mock('../src/shell/workspace', () => ({ useWorkspace: () => ({ workspace: { _id: 'w1' } }) }));
vi.mock('../src/agents/useRunAvailability', () => ({ useRunAvailability: () => undefined, useNoRun: () => undefined }));
vi.mock('../src/attachments/useUploads', () => ({
  useAttachLimits: () => null,
  useUploads: () => ({ busy: false, failed: false, ready: [], clear: () => {} }),
  useFileDrop: () => ({ over: false }),
}));
vi.mock('../src/attachments/AttachUI', () => ({ AttachButton: () => null, UploadTray: () => null }));

// A browser that does not size a box to its text itself, so the box is measured.
vi.stubGlobal('CSS', { supports: () => false });
const { Composer } = await import('../src/chat/Composer');
const { chatDraftKey, channelDrafts, clearChatDraft, forgetChatDrafts, forgetHomeChatDrafts, readChatDraft, writeChatDraft } = await import('../src/chat/drafts');

const DAY = 24 * 60 * 60 * 1000;
let root: Root;
let host: HTMLDivElement;

/**
 * Web Locks as a browser keeps them, for one page: each name is granted to one request at a time, in the order asked.
 * `crash()` lets go of every lock held, as the browser does when the tab holding them goes.
 */
function fakeLocks() {
  const tails = new Map<string, Promise<void>>();
  let crashed = () => {};
  let crash = new Promise<void>((resolve) => (crashed = resolve));
  const request = (name: string, a: unknown, b?: unknown) => {
    const opts = (typeof a === 'function' ? {} : a) as { signal?: AbortSignal };
    const work = (typeof a === 'function' ? a : b) as (lock: { name: string }) => unknown;
    const before = tails.get(name) ?? Promise.resolve();
    let granted = false;
    const result = new Promise((resolve, reject) => {
      opts.signal?.addEventListener('abort', () => !granted && reject(new DOMException('Aborted', 'AbortError')));
      void before.then(() => {
        if (opts.signal?.aborted) return;
        granted = true;
        Promise.race([Promise.resolve(work({ name })), crash]).then(resolve, reject);
      });
    });
    // The next request waits for this one to end, and for those before it even when this one was stopped.
    tails.set(name, before.then(() => result).then(() => {}, () => {}));
    return result;
  };
  return {
    request,
    crash: () => {
      crashed();
      crash = new Promise<void>((resolve) => (crashed = resolve));
    },
  };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // Without Web Locks unless a test gives them.
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  localStorage.clear();
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const area = () => host.querySelector('textarea')!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area(), value);
    area().setSelectionRange(value.length, value.length);
    area().dispatchEvent(new Event('input', { bubbles: true }));
  });
const enter = () => act(async () => void area().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
const open = (draft: string | undefined, onSend: () => Promise<unknown> = async () => {}) =>
  act(async () => root.render(createElement(Composer, { key: draft ?? 'none', placeholder: 'Message #design', onSend, draft })));
/** The page goes (a reload, a crash) and comes back. */
const reload = async (draft: string) => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await open(draft);
};

describe('where a draft is kept', () => {
  test('one key per member, channel and thread, behind the home it was typed in', () => {
    const local = chatDraftKey('local', 'me1', 'c1');
    expect(local).toBe('atlas.unsaved.chat.me1.c1');
    expect(chatDraftKey('local', 'me1', 'c1', 't1')).toBe('atlas.unsaved.chat.me1.c1.t1');
    // Another person (a member is one person in one workspace), channel or home is another key.
    const keys = [local, chatDraftKey('local', 'me2', 'c1'), chatDraftKey('local', 'me1', 'c2'), chatDraftKey('studio', 'me1', 'c1')];
    expect(new Set(keys).size).toBe(4);
    expect(chatDraftKey('studio', 'me1', 'c1')).toBe('krnl.home.studio:atlas.unsaved.chat.me1.c1');
  });

  test('an empty box keeps nothing, and a draft older than 30 days or unreadable is dropped', () => {
    const key = chatDraftKey('local', 'me1', 'c1');
    const now = Date.UTC(2026, 11, 16);
    writeChatDraft(key, { text: 'Venue shortlist', question: true, mentions: [], unsent: [] }, now);
    expect(readChatDraft(key, now + DAY)).toMatchObject({ text: 'Venue shortlist', question: true, savedAt: now });
    expect(readChatDraft(key, now + 31 * DAY)).toBeNull();
    expect(localStorage.getItem(key)).toBeNull();

    writeChatDraft(key, { text: 'Venue shortlist', question: false, mentions: [], unsent: [] }, now);
    writeChatDraft(key, { text: '   ', question: false, mentions: [], unsent: [] }, now);
    expect(localStorage.getItem(key)).toBeNull();

    localStorage.setItem(key, '{"text": 3}');
    expect(readChatDraft(key, now)).toBeNull();
    localStorage.setItem(key, 'not json');
    expect(readChatDraft(key, now)).toBeNull();
  });

  test("a channel's drafts are its own box and its threads, never a channel whose id starts the same", () => {
    const now = Date.now();
    const d = (text: string) => ({ text, question: false, mentions: [], unsent: [] });
    writeChatDraft(chatDraftKey('local', 'me1', 'c1'), d('main'), now);
    writeChatDraft(chatDraftKey('local', 'me1', 'c1', 't1'), d('thread'), now);
    writeChatDraft(chatDraftKey('local', 'me1', 'c10'), d('other channel'), now);
    writeChatDraft(chatDraftKey('local', 'me2', 'c1'), d('other person'), now);
    expect(channelDrafts('local', 'me1', 'c1', now).map((x) => x.draft.text).sort()).toEqual(['main', 'thread']);
    for (const { key } of channelDrafts('local', 'me1', 'c1', now)) clearChatDraft(key);
    expect(channelDrafts('local', 'me1', 'c1', now)).toEqual([]);
    expect(channelDrafts('local', 'me1', 'c10', now)).toHaveLength(1);
  });
});

describe('the chat box keeps its draft', () => {
  const design = 'atlas.unsaved.chat.me1.c-design';

  test('a reload brings back what was typed, in that box only', async () => {
    await open(design);
    await type('Half a thought about the venue');
    await reload(design);
    expect(area().value).toBe('Half a thought about the venue');

    // Another channel, or another person's box for this one, starts empty.
    await open('atlas.unsaved.chat.me1.c-general');
    expect(area().value).toBe('');
    await open('atlas.unsaved.chat.me2.c-design');
    expect(area().value).toBe('');
    // A box with no draft key (an edit, a comment) keeps nothing.
    await open(undefined);
    expect(area().value).toBe('');
    expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))).toEqual([design]);
  });

  test('sending clears it', async () => {
    const onSend = vi.fn(async () => {});
    await open(design, onSend);
    await type('Booked the hall');
    await enter();
    expect(onSend).toHaveBeenCalledWith('Booked the hall', { needsReply: false, files: [], sendId: expect.any(String), to: {} });
    expect(localStorage.getItem(design)).toBeNull();
    await reload(design);
    expect(area().value).toBe('');
  });

  test('a send that fails keeps it, to come back after a reload', async () => {
    await open(design, async () => {
      throw new Error('offline');
    });
    await type('Booked the hall');
    await enter();
    expect(area().value).toBe('Booked the hall');
    await reload(design);
    expect(area().value).toBe('Booked the hall');
  });

  test('a failed send set aside while a new draft is typed comes back too', async () => {
    let fail: (e: Error) => void = () => {};
    await open(design, () => new Promise((_, reject) => (fail = reject)));
    await type('First message');
    await enter();
    await type('Second, still typing');
    await act(async () => fail(new Error('offline')));
    expect(host.textContent).toContain('Not sent: First message');
    await reload(design);
    expect(area().value).toBe('Second, still typing');
    expect(host.textContent).toContain('Not sent: First message');
  });

  test('Restore and a reload keep one send id, but changing the message starts a new send', async () => {
    const ids: (string | undefined)[] = [];
    let fail!: () => void;
    const onSend = (_body: string, { sendId }: { sendId?: string }) => {
      ids.push(sendId);
      return new Promise<void>((_, reject) => (fail = () => reject(new Error('Lost answer'))));
    };
    const show = () => act(async () => root.render(createElement(Composer, { placeholder: 'Message #design', draft: design, onSend })));
    await show();
    await type('Booked the hall');
    await enter();
    await type('Something else');
    await act(async () => fail());
    await type('');
    const restore = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Restore')!;
    await act(async () => restore.click());
    await act(async () => root.unmount());
    root = createRoot(host);
    await show();
    await enter();
    await act(async () => fail());
    await type('Booked a different hall');
    await enter();
    await act(async () => fail());
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  test('a message on its way is kept until it lands, even when its box closes first', async () => {
    let land: () => void = () => {};
    await open(design, () => new Promise<void>((resolve) => (land = resolve)));
    await type('Booked the hall');
    await enter();
    expect(area().value).toBe('');
    // Mid-send, the draft still holds it, set aside: a reload now would not lose it.
    expect(readChatDraft(design)?.unsent.map((u) => u.text)).toEqual(['Booked the hall']);
    // The box closes (another channel), then the send lands: nothing is left to restore.
    await act(async () => root.unmount());
    await act(async () => land());
    expect(localStorage.getItem(design)).toBeNull();
    root = createRoot(host);
  });

  test('a send that fails after its box has closed is still there when the box opens again', async () => {
    let fail: (e: Error) => void = () => {};
    await open(design, () => new Promise((_, reject) => (fail = reject)));
    await type('Booked the hall');
    await enter();
    await act(async () => root.unmount());
    await act(async () => fail(new Error('offline')));
    root = createRoot(host);
    await open(design);
    expect(host.textContent).toContain('Not sent: Booked the hall');
  });

  test('storage that is full or blocked loses nothing on screen and throws nothing', () => {
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
      key: () => null,
      length: 0,
    };
    expect(() => writeChatDraft(design, { text: 'Kept on screen', question: false, mentions: [], unsent: [] }, Date.now(), full)).not.toThrow();
    expect(readChatDraft(design, Date.now(), null)).toBeNull();
  });

  test('full storage drops the older draft rather than keep it, so a sent message never comes back', () => {
    // A draft kept before the storage filled up.
    const kept = new Map([[design, JSON.stringify({ text: 'Booked the hall', question: false, mentions: [], unsent: [], savedAt: Date.now() })]]);
    const full = {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: (k: string) => void kept.delete(k),
      key: () => null,
      length: 0,
    };
    expect(readChatDraft(design, Date.now(), full)?.text).toBe('Booked the hall');
    // The message is sent: the box now holds the message on its way, which cannot be written.
    const sending = { id: 's1', text: 'Booked the hall', question: false, mentions: [], sending: true as const };
    writeChatDraft(design, { text: '', question: false, mentions: [], unsent: [sending] }, Date.now(), full);
    expect(readChatDraft(design, Date.now(), full)).toBeNull();
  });

  test('a box in a page whose storage is full shows an empty box after a send and a reload', async () => {
    await open(design);
    await type('Booked the hall');
    const proto = Object.getPrototypeOf(localStorage) as Storage;
    const setItem = vi.spyOn(proto, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    try {
      await enter();
      await reload(design);
      expect(area().value).toBe('');
    } finally {
      setItem.mockRestore();
    }
  });

  test('opening a box writes nothing, so it does not restart the 30 days', async () => {
    const savedAt = Date.now() - 20 * DAY;
    const raw = JSON.stringify({ text: 'From three weeks ago', question: false, mentions: [], unsent: [], savedAt });
    localStorage.setItem(design, raw);
    await open(design);
    expect(area().value).toBe('From three weeks ago');
    expect(localStorage.getItem(design)).toBe(raw);
  });

  test('signing out on purpose forgets every chat draft on this device, and nothing else', () => {
    const now = Date.now();
    const d = { text: 'Half written', question: false, mentions: [], unsent: [] };
    writeChatDraft(chatDraftKey('local', 'me1', 'c1'), d, now);
    writeChatDraft(chatDraftKey('local', 'me1', 'c1', 't1'), d, now);
    writeChatDraft(chatDraftKey('studio', 'me2', 'c2'), d, now);
    localStorage.setItem('atlas.unsaved.doc.d1', 'a page draft');
    localStorage.setItem('krnl.home.studio:atlas.theme', 'dark');
    forgetChatDrafts();
    expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).sort()).toEqual([
      'atlas.unsaved.doc.d1',
      'krnl.home.studio:atlas.theme',
    ]);
  });

  test("signing one home out forgets that home's chat drafts, and no other home's", () => {
    const now = Date.now();
    const d = { text: 'Half written', question: false, mentions: [], unsent: [] };
    writeChatDraft(chatDraftKey('local', 'me1', 'c1'), d, now);
    writeChatDraft(chatDraftKey('studio', 'me2', 'c2'), d, now);
    writeChatDraft(chatDraftKey('studio', 'me2', 'c2', 't1'), d, now);
    writeChatDraft(chatDraftKey('other', 'me3', 'c3'), d, now);
    localStorage.setItem('krnl.home.studio:atlas.theme', 'dark');
    forgetHomeChatDrafts('studio');
    expect(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).sort()).toEqual(
      [chatDraftKey('local', 'me1', 'c1'), chatDraftKey('other', 'me3', 'c3'), 'krnl.home.studio:atlas.theme'].sort(),
    );
  });
});

/**
 * Two tabs on one channel. Each tab is a box of its own on the same storage. A browser tells a tab about another tab's
 * write with a `storage` event; here `tell()` sends that event for the draft as it is now, to both boxes, the way the
 * other tab would get it (the tab that wrote it takes back only what it already holds).
 */
describe('two tabs on one channel', () => {
  const design = 'atlas.unsaved.chat.me1.c-design';
  type Tab = Awaited<ReturnType<typeof openTab>>;
  const tabs: Tab[] = [];
  afterEach(async () => {
    for (const t of tabs.splice(0)) await t.close();
  });

  async function openTab(onSend: (body: string) => Promise<unknown> = async () => {}, feed?: { newest: number; mine: { body: string; at: number; sendId?: string }[] }) {
    const host = document.body.appendChild(document.createElement('div'));
    let root = createRoot(host);
    const props = { placeholder: 'Message #design', draft: design, onSend, feed };
    await act(async () => root.render(createElement(Composer, props)));
    const box = () => host.querySelector('textarea')!;
    const tab = {
      box,
      text: () => box().value,
      notSent: () => [...host.querySelectorAll('[aria-label="Messages not sent"] li')].map((li) => li.textContent),
      stillSending: () => [...host.querySelectorAll('[aria-label="Messages still sending"] li')].map((li) => li.textContent),
      type: (value: string) =>
        act(async () => {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value);
          box().setSelectionRange(value.length, value.length);
          box().dispatchEvent(new Event('input', { bubbles: true }));
        }),
      enter: () => act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))),
      /** The feed loads, or changes. */
      feed: (next: typeof feed) => act(async () => root.render(createElement(Composer, { ...props, feed: next }))),
      /** The page goes (a reload, a crash, a closed tab). */
      unmount: () => act(async () => root.unmount()),
      /** The page comes back. */
      reopen: async (next = feed) => {
        root = createRoot(host);
        await act(async () => root.render(createElement(Composer, { ...props, feed: next })));
      },
      close: async () => {
        await act(async () => root.unmount());
        host.remove();
      },
    };
    tabs.push(tab);
    return tab;
  }
  const tell = () =>
    act(async () => void window.dispatchEvent(new StorageEvent('storage', { key: design, newValue: localStorage.getItem(design) })));
  /** A send whose answer waits until the test lets it go. */
  const held = () => {
    const sends: { body: string; land: () => void; fail: () => void }[] = [];
    const onSend = (body: string) =>
      new Promise<void>((resolve, reject) => sends.push({ body, land: resolve, fail: () => reject(new Error('offline')) }));
    return { sends, onSend };
  };

  test('a tab shows what the other tab types', async () => {
    const a = await openTab();
    const b = await openTab();
    await a.type('Half a thought');
    await tell();
    expect(b.text()).toBe('Half a thought');
    expect(a.text()).toBe('Half a thought');
  });

  test('a copy shown in another tab empties when the first tab sends it, so it cannot be sent twice', async () => {
    const a = held();
    localStorage.setItem(design, JSON.stringify({ text: 'Booked the hall', question: false, mentions: [], unsent: [], savedAt: Date.now() }));
    const first = await openTab(a.onSend);
    const second = await openTab();
    expect(second.text()).toBe('Booked the hall');
    await first.enter();
    await tell();
    expect(second.text()).toBe('');
    // Another tab's message on its way is not offered as not sent.
    expect(second.notSent()).toEqual([]);
    a.sends[0].land();
    await act(async () => {});
    await tell();
    expect(localStorage.getItem(design)).toBeNull();
    expect(second.text()).toBe('');
  });

  test("a send that lands takes out only itself: typing in the other tab since stays", async () => {
    const b = held();
    const first = await openTab();
    const second = await openTab(b.onSend);
    await second.type('bar');
    await tell();
    await second.enter();
    await tell();
    expect(first.text()).toBe('');
    expect(first.notSent()).toEqual([]);
    // While "bar" is on its way, the person types in the first tab.
    await first.type('foo');
    await tell();
    expect(second.text()).toBe('foo');
    b.sends[0].land();
    await act(async () => {});
    expect(readChatDraft(design)).toMatchObject({ text: 'foo', unsent: [] });
    await tell();
    expect(first.text()).toBe('foo');
    // A reload finds the typing, not the sent message.
    await first.unmount();
    await first.reopen();
    expect(first.text()).toBe('foo');
    expect(first.notSent()).toEqual([]);
  });

  test("a send that fails after its tab closed shows as not sent in the other tab", async () => {
    const a = held();
    const first = await openTab(a.onSend);
    const second = await openTab();
    await first.type('Booked the hall');
    await tell();
    await first.enter();
    await tell();
    await first.unmount();
    await act(async () => a.sends[0].fail());
    await tell();
    expect(second.notSent()).toEqual([expect.stringContaining('Not sent: Booked the hall')]);
  });

  test('a message on its way when the page went shows as not sent, until the feed shows it was sent', async () => {
    const a = held();
    // The feed's newest message is at 1000 (the server's clock) when it is sent.
    const tab = await openTab(a.onSend, { newest: 1000, mine: [] });
    await tab.type('Booked the hall');
    await tab.enter();
    await tab.unmount();
    // The page comes back before its feed has loaded: nothing can tell yet whether it was sent.
    await tab.reopen(undefined);
    expect(tab.notSent()).toEqual([expect.stringContaining('Not sent: Booked the hall')]);
    // The feed loads. The same words from me, but from before the send: that is another message.
    await tab.feed({ newest: 1000, mine: [{ body: 'Booked the hall', at: 900 }] });
    expect(tab.notSent()).toHaveLength(1);
    // A later message of mine with those words: it was sent after all.
    await tab.feed({ newest: 1200, mine: [{ body: 'Booked the hall', at: 1200 }, { body: 'Booked the hall', at: 900 }] });
    expect(tab.notSent()).toEqual([]);
    expect(localStorage.getItem(design)).toBeNull();
  });

  test('another send with the same words leaves the draft alone, but its own id settles it even after an edit', async () => {
    const tab = await openTab(held().onSend, { newest: 1000, mine: [] });
    await tab.type('Booked the hall');
    await tab.enter();
    const sendId = readChatDraft(design)!.unsent[0].id;
    await tab.unmount();
    await tab.reopen({ newest: 1200, mine: [{ body: 'Booked the hall', at: 1200, sendId: 'another-send' }] });
    expect(tab.notSent()).toHaveLength(1);
    await tab.feed({ newest: 1200, mine: [{ body: 'Booked the main hall', at: 1200, sendId }] });
    expect(tab.notSent()).toEqual([]);
  });

  test('with Web Locks, a message another tab is sending shows as still sending, and as not sent once that tab goes', async () => {
    const locks = fakeLocks();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    const a = held();
    const first = await openTab(a.onSend);
    const second = await openTab();
    await first.type('Booked the hall');
    await tell();
    await first.enter();
    await tell();
    expect(second.notSent()).toEqual([]);
    expect(second.stillSending()).toEqual([expect.stringContaining('Still sending: Booked the hall')]);
    // The first tab goes before its send is answered, and the server never had it.
    await first.unmount();
    await act(async () => locks.crash());
    await vi.waitFor(() => expect(second.notSent()).toEqual([expect.stringContaining('Not sent: Booked the hall')]));
    expect(second.stillSending()).toEqual([]);
  });

  test('with Web Locks, a tab that opens while another is sending shows it as still sending, until it lands', async () => {
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks() });
    const a = held();
    const first = await openTab(a.onSend);
    await first.type('Booked the hall');
    await first.enter();
    const second = await openTab();
    // Not offered to restore and send again while the first tab's send may still land.
    expect(second.notSent()).toEqual([]);
    expect(second.stillSending()).toEqual([expect.stringContaining('Still sending: Booked the hall')]);
    a.sends[0].land();
    await vi.waitFor(() => expect(second.stillSending()).toEqual([]));
    expect(second.notSent()).toEqual([]);
    expect(localStorage.getItem(design)).toBeNull();
  });

  test('a message set aside after the feed has shown it sent is let go at once', async () => {
    const a = held();
    // The feed in the second tab already shows the message, landed at 1200: its answer was lost on the way back.
    const second = await openTab(undefined, { newest: 1200, mine: [{ body: 'Booked the hall', at: 1200 }] });
    const first = await openTab(a.onSend, { newest: 1000, mine: [] });
    await first.type('Booked the hall');
    await tell();
    await first.enter();
    await tell();
    await first.unmount();
    // The first tab hears nothing back and marks it not sent; the second tab's feed has not changed since.
    await act(async () => a.sends[0].fail());
    await tell();
    expect(second.notSent()).toEqual([]);
  });

  test('with Web Locks, a send whose page went shows as not sent when the box opens again', async () => {
    const locks = fakeLocks();
    Object.defineProperty(navigator, 'locks', { configurable: true, value: locks });
    const a = held();
    const tab = await openTab(a.onSend);
    await tab.type('Booked the hall');
    await tab.enter();
    await tab.unmount();
    await act(async () => locks.crash());
    await tab.reopen();
    await vi.waitFor(() => expect(tab.notSent()).toEqual([expect.stringContaining('Not sent: Booked the hall')]));
    expect(tab.stillSending()).toEqual([]);
  });

  test('a message set aside keeps its mentions, and matches the sent body with them written in', async () => {
    const asha = { id: 'kd7asha00000000001', name: 'Asha', start: 0, end: 5 };
    localStorage.setItem(
      design,
      JSON.stringify({
        text: '',
        question: false,
        mentions: [],
        unsent: [{ id: 's1', text: '@Asha can you book it?', question: false, mentions: [asha], after: 10, sending: true }],
        savedAt: Date.now(),
      }),
    );
    const tab = await openTab(undefined, { newest: 10, mine: [] });
    expect(tab.notSent()).toHaveLength(1);
    await tab.feed({ newest: 20, mine: [{ body: '<@kd7asha00000000001> can you book it?', at: 20 }] });
    expect(tab.notSent()).toEqual([]);
  });
});

test('the box grows when "Needs reply" takes room beside it and the text wraps', async () => {
  // happy-dom lays nothing out: the text needs as many pixels as `needed` says.
  let needed = 40;
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', { configurable: true, get: () => needed });
  try {
    await open(undefined);
    await type('Who owns the venue for the launch?');
    expect(area().style.height).toBe('40px');
    needed = 64;
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')!.click());
    expect(area().style.height).toBe('64px');
  } finally {
    delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
  }
});

describe('asking a question that mentions no one', () => {
  test('the box says so before it is sent, and stops once someone is mentioned', async () => {
    await open(undefined);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Ask"]')!.click());
    // Nothing typed yet: nothing to warn about.
    expect(host.querySelector('[data-unasked]')).toBeNull();
    await type('Who owns the venue?');
    expect(host.querySelector('[role="status"] [data-unasked]')?.textContent).toContain('No one mentioned');

    await type('Who owns the venue? @');
    await act(async () => void area().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(area().value).toContain('@Asha');
    expect(host.querySelector('[data-unasked]')).toBeNull();
    // The caret is after the name at once, not a frame later, or the next letter typed lands at the end of the box.
    expect(area().selectionStart).toBe(area().value.indexOf('@Asha ') + '@Asha '.length);
  });
});
