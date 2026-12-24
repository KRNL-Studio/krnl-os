// @vitest-environment happy-dom
// What the app does for one home stays with that home: an upload goes to the home it started in and stops
// when that home closes (#1); what the browser keeps (board changes waiting, page backups, drafts, an
// export) is filed under its home (#2); file downloads and uploads go through the home's own transport
// (#10); and the Local sign-in's profile and launch token never reach a remote home (#11).
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ConvexReactClient } from '../../backend/client';
import { BoardOutbox, outboxFor, outboxKey } from '../../boards/outbox';
import { chatDraftKey, writeChatDraft } from '../../chat/drafts';
import { draftPrefix, parseDraft, saveDraft } from '../../issues/newIssueDraft';
import { readBackup, writeBackup } from '../../docs/saveState';
import { fileFetcher, start as startExport, viewOf as exportViewOf } from '../../export/controller';
import { keyOf } from '../../export/runner';
import { nativeGitHubToken } from '../../github/nativeGitHub';
import { uploadDocumentAttachment } from '../../knowledge/attachments';
import { setActiveHomeClient } from '../active';
import { clientFor, createHomeEnv } from '../connection';
import { profileHint } from '../localOnly';
import { markHomeRemoved, forgetHomeData, homeKeyPrefix, homeScopedKey } from '../scope';
import { forgetHomeTyping } from '../signOut';
import { homeMediaLinks } from '../links';
import { imageSource } from '../../boards/boardExport';
import { forgetStagedExports, indexedDbStaging, memoryStaging, type Run } from '../../export/staging';
import type { WorkspaceHome } from '../types';
import { asDesktopWindow, fakeNative, MemoryStorage, settle, type FakeNative } from './fakes';

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED' },
  RealtimeClient: class {
    channel() {
      return { on: () => ({}), subscribe: () => {} };
    }
    setAuth() {
      return Promise.resolve();
    }
    removeChannel() {
      return Promise.resolve();
    }
    disconnect() {
      return Promise.resolve();
    }
  },
}));

const TOKEN = 'vps-admin-token-0123456789abcdefghij';
const home = (n: number): WorkspaceHome => ({
  id: `home_${n}`,
  name: `VPS ${n}`,
  hostType: 'vps',
  endpointUrl: `https://vps${n}.example.com`,
  authMode: 'token',
  authRef: `ref_00000000000${n}`,
  addedAt: 1,
});

let native: FakeNative;
let undo: () => void;

beforeEach(() => {
  native = fakeNative();
  native.accepted.add(TOKEN);
  for (const n of [1, 2]) native.records.set(home(n).authRef!, { endpoint: home(n).endpointUrl, token: TOKEN });
  undo = asDesktopWindow(native);
  localStorage.clear();
});
afterEach(() => {
  setActiveHomeClient(null);
  undo();
  vi.unstubAllGlobals();
});

const remote = (n: number) => clientFor(home(n), createHomeEnv(native));
const fetches = () => native.calls.filter((c) => c.command === 'remote_home_fetch').map((c) => c.args);

describe('an upload (#1)', () => {
  function serveUploads(onChunk: (index: number) => void = () => {}) {
    native.other = (args) => {
      if (args.path === '/api/attachments/start')
        return { status: 200, body: { uploadId: 'u1', uploadKey: 'k1', chunkBytes: 4 } };
      const chunk = /\/chunk\/(\d+)$/.exec(args.path);
      if (chunk) {
        onChunk(Number(chunk[1]));
        return { status: 200, body: {} };
      }
      if (args.path.endsWith('/finish'))
        return { status: 200, body: { storageId: 's1', url: '/api/storage/f?storageId=s1', name: 'a', size: 12 } };
      return null;
    };
  }
  const file = () => new File([new Uint8Array(12)], 'a.bin', { type: 'application/octet-stream' });

  test('goes to the home it started in, whatever opens meanwhile, and names that home when it is done', async () => {
    const first = remote(1);
    const second = remote(2);
    setActiveHomeClient(first);
    serveUploads((index) => {
      // Another home opens while the upload is under way.
      if (index === 0) setActiveHomeClient(second);
    });
    const heard: unknown[] = [];
    const listen = (e: Event) => heard.push((e as CustomEvent).detail);
    addEventListener('atlas:attachment-uploaded', listen);
    await uploadDocumentAttachment('d1' as never, file(), async () => null);
    removeEventListener('atlas:attachment-uploaded', listen);
    expect(new Set(fetches().map((f) => f.endpoint))).toEqual(new Set([home(1).endpointUrl]));
    expect(fetches().map((f) => f.path)).toEqual([
      '/api/attachments/start',
      '/api/attachments/u1/chunk/0',
      '/api/attachments/u1/chunk/1',
      '/api/attachments/u1/chunk/2',
      '/api/attachments/u1/finish',
    ]);
    expect(heard).toEqual([{ docId: 'd1', homeId: home(1).id }]);
    await first.close();
    await second.close();
  });

  test('stops when its home closes: no chunk after, and no word of it in the next home', async () => {
    const first = remote(1);
    setActiveHomeClient(first);
    serveUploads((index) => {
      if (index === 0) void first.close();
    });
    const heard = vi.fn();
    addEventListener('atlas:attachment-uploaded', heard);
    const error = await uploadDocumentAttachment('d1' as never, file(), async () => null).catch((e: unknown) => e);
    removeEventListener('atlas:attachment-uploaded', heard);
    expect((error as DOMException).name).toBe('AbortError');
    expect(fetches().map((f) => f.path)).toEqual(['/api/attachments/start', '/api/attachments/u1/chunk/0']);
    expect(heard).not.toHaveBeenCalled();
  });
});

describe('what the browser keeps is filed under its home (#2)', () => {
  test("keys: the Local home's are the ones it always had, a remote home's name it", () => {
    expect(homeScopedKey('atlas.unsaved.d1', 'local')).toBe('atlas.unsaved.d1');
    expect(homeScopedKey('atlas.unsaved.d1', undefined)).toBe('atlas.unsaved.d1');
    expect(homeScopedKey('atlas.unsaved.d1', 'home_1')).toBe('krnl.home.home_1:atlas.unsaved.d1');
    expect(outboxKey('b1')).toBe('atlas.canvas.outbox.b1');
    expect(outboxKey('b1', 'home_1')).toBe('krnl.home.home_1:atlas.canvas.outbox.b1');
    expect(keyOf({ scope: 'personal', userId: 'u1' }, 'local')).toBe('me:u1');
    expect(keyOf({ scope: 'personal', userId: 'u1' }, 'home_2')).toBe('krnl.home.home_2:me:u1');
  });

  test('late page, chat, issue and board writes cannot bring back a removed home', async () => {
    const id = 'home_1';
    const storage = new MemoryStorage();
    const issue = parseDraft(JSON.stringify({ projectId: 'p', title: 'Review', savedAt: 1 }))!;
    const draft = { text: 'Review', question: false, mentions: [], unsent: [] };
    const sent: string[] = [];
    const board = new BoardOutbox('b1', async (_id, ops) => void sent.push(...ops.map((o) => o.hid)), storage, id);
    markHomeRemoved(id, storage);
    forgetHomeData(id, storage);
    expect(writeBackup('d1', [{}], id, 1, storage)).toBe(false);
    writeChatDraft(chatDraftKey(id, 'me', 'room'), draft, 1, storage);
    expect(saveDraft(draftPrefix(id, 'w', 'me'), 'entry', issue, storage)).toBe(false);
    board.add([{ hid: 'h1', label: 'Move', op: '{}', inv: '{}' }]);
    await settle();
    board.dispose();
    expect(sent).toEqual([]);
    expect(Array.from({ length: storage.length }, (_, i) => storage.key(i)).some((k) => k?.startsWith(homeKeyPrefix(id)))).toBe(false);
    expect(writeBackup('d1', [{}], 'home_2', 1, storage)).toBe(true);
  });

  test('queued board ops are never sent once the home is marked removed', async () => {
    const id = 'home_1';
    const storage = new MemoryStorage();
    let releaseFirst!: () => void;
    const sent: string[][] = [];
    const board = new BoardOutbox(
      'b1',
      (_boardId, ops) => {
        sent.push(ops.map((o) => o.hid));
        if (sent.length === 1) return new Promise<void>((resolve) => (releaseFirst = resolve));
        return Promise.resolve();
      },
      storage,
      id,
    );
    board.add([{ hid: 'h1', label: 'First', op: '{}', inv: '{}' }]);
    board.add([{ hid: 'h2', label: 'Second', op: '{}', inv: '{}' }]);
    expect(sent).toEqual([['h1']]);
    markHomeRemoved(id, storage);
    forgetHomeData(id, storage);
    releaseFirst();
    await settle();
    expect(sent).toEqual([['h1']]);
    expect(board.pending).toBe(0);
    expect(storage.getItem(outboxKey('b1', id))).toBeNull();
    board.dispose();
  });

  test('forgetHomeData reports storage deletion failures instead of swallowing them', () => {
    const storage = new MemoryStorage();
    storage.setItem(homeScopedKey('atlas.unsaved.d1', 'home_1'), 'x');
    storage.removeItem = () => {
      throw new Error('blocked');
    };
    expect(() => forgetHomeData('home_1', storage)).toThrow('Could not delete local data for this home');
    expect(storage.getItem(homeScopedKey('atlas.unsaved.d1', 'home_1'))).toBe('x');
  });

  test("a page's backup in one home is not offered in another with the same page id", () => {
    writeBackup('d1', [{ id: 'typed in VPS 1' }], 'home_1', Date.now(), localStorage);
    expect(readBackup('d1', [], 'home_1', Date.now(), localStorage)?.blocks).toEqual([{ id: 'typed in VPS 1' }]);
    expect(readBackup('d1', [], 'home_2', Date.now(), localStorage)).toBeNull();
    expect(readBackup('d1', [], 'local', Date.now(), localStorage)).toBeNull();
    expect(localStorage.getItem('krnl.home.home_1:atlas.unsaved.d1')).toContain('typed in VPS 1');
  });

  test("a board's queue belongs to its home's client, sends only there, and stops when it closes", async () => {
    const storage = new MemoryStorage();
    const first = remote(1);
    const second = remote(2);
    const sent: string[] = [];
    const sendVia = (name: string) => async () => void sent.push(name);
    const a = outboxFor(first, 'b1', sendVia('vps1'), storage);
    const b = outboxFor(second, 'b1', sendVia('vps2'), storage);
    expect(a).not.toBe(b);
    expect(outboxFor(first, 'b1', sendVia('again'), storage)).toBe(a);
    a.add([{ hid: 'h1', label: 'Move', op: '{}', inv: '{}' }]);
    await settle();
    expect(sent).toEqual(['vps1']);

    // Ops left waiting when the home closes stay in its own storage, and are not sent by anyone.
    const stuck = outboxFor(first, 'b2', () => new Promise(() => {}), storage);
    stuck.add([{ hid: 'h2', label: 'Move', op: '{}', inv: '{}' }]);
    await first.close();
    expect(storage.getItem(outboxKey('b2', 'home_1'))).toContain('h2');
    expect(storage.getItem(outboxKey('b2'))).toBeNull();
    stuck.add([{ hid: 'h3', label: 'Move', op: '{}', inv: '{}' }]);
    expect(storage.getItem(outboxKey('b2', 'home_1'))).not.toContain('h3');
    // The next client for that home starts a fresh queue, which picks up what was left.
    const again = remote(1);
    const resent: string[] = [];
    outboxFor(again, 'b2', async (_id, ops) => void resent.push(...ops.map((o) => o.hid)), storage);
    await settle();
    expect(resent).toEqual(['h2']);
    await second.close();
    await again.close();
  });

  test("a removed home's kept data goes with it, and only its own", () => {
    localStorage.setItem('krnl.home.home_1:atlas.unsaved.d1', 'x');
    localStorage.setItem('krnl.home.home_10:atlas.unsaved.d1', 'y');
    localStorage.setItem('atlas.unsaved.d1', 'local');
    forgetHomeData('home_1');
    expect(localStorage.getItem('krnl.home.home_1:atlas.unsaved.d1')).toBeNull();
    expect(localStorage.getItem('krnl.home.home_10:atlas.unsaved.d1')).toBe('y');
    expect(localStorage.getItem('atlas.unsaved.d1')).toBe('local');
    forgetHomeData('local');
    expect(localStorage.getItem('atlas.unsaved.d1')).toBe('local');
  });

  test('the Local queue keeps its key, so changes saved before homes existed are still sent', async () => {
    const storage = new MemoryStorage();
    storage.setItem('atlas.canvas.outbox.b1', JSON.stringify([{ hid: 'old', label: 'x', op: '{}', inv: '{}' }]));
    const sent: string[] = [];
    new BoardOutbox('b1', async (_id, ops) => void sent.push(...ops.map((o) => o.hid)), storage, 'local');
    await settle();
    expect(sent).toEqual(['old']);
  });
});

describe("files go through their home's transport (#10)", () => {
  test("an export's files from a remote home are fetched by the native side, the Local home's by the page", async () => {
    native.other = (args) => (args.path.startsWith('/api/storage/') ? { status: 200, body: { ok: 1 } } : null);
    const client = remote(1);
    const pageFetch = vi.fn(async () => new Response('local bytes'));
    vi.stubGlobal('fetch', pageFetch);
    const blob = await fileFetcher(client)(
      `${home(1).endpointUrl}/api/storage/x?storageId=s1&token=t`,
      new AbortController().signal,
    );
    expect(await blob.text()).toBe('{"ok":1}');
    expect(fetches().slice(-1)[0]).toMatchObject({ method: 'GET', path: '/api/storage/x?storageId=s1&token=t' });
    expect(pageFetch).not.toHaveBeenCalled();
    // A link to anywhere else is not fetched with this home's sign-in.
    await expect(
      fileFetcher(client)('https://evil.example.com/api/storage/x', new AbortController().signal),
    ).rejects.toThrow(/Not a link on this home/);

    const local = await fileFetcher(null)(
      'https://public.example.com/api/storage/x?storageId=s1',
      new AbortController().signal,
    );
    expect(await local.text()).toBe('local bytes');
    expect(pageFetch).toHaveBeenCalledWith(`${location.origin}/api/storage/x?storageId=s1`, expect.anything());
    await client.close();
  });

  test("a board image goes to the board's home, by the upload link that home gave", async () => {
    native.other = (args) =>
      args.path.startsWith('/api/storage/upload') ? { status: 200, body: { storageId: 's9' } } : null;
    const client: ConvexReactClient = remote(1);
    const res = await client.fetch(`${home(1).endpointUrl}/api/storage/upload?token=abc`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(await res.json()).toEqual({ storageId: 's9' });
    expect(fetches().slice(-1)[0]).toMatchObject({
      endpoint: home(1).endpointUrl,
      method: 'POST',
      path: '/api/storage/upload?token=abc',
    });
    await client.close();
  });
});

describe('the Local sign-in stays local (#11)', () => {
  const user = {
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.com',
    profilePictureUrl: 'https://p/x.png',
  };

  test('users.ensure is told the Local profile on the Local home only', () => {
    expect(profileHint('local', user)).toEqual({
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      avatarUrl: 'https://p/x.png',
    });
    expect(profileHint('home_1', user)).toEqual({});
  });

  test('the launch token is not offered for GitHub while a remote home is open', async () => {
    expect(nativeGitHubToken()).toBe('local-launch-token');
    const client = remote(1);
    setActiveHomeClient(client);
    expect(nativeGitHubToken()).toBeUndefined();
    setActiveHomeClient(null);
    expect(nativeGitHubToken()).toBe('local-launch-token');
    await client.close();
  });
});

describe("a remote home's board pictures (R2 #3)", () => {
  test('the media map, keyed by file name, is resolved against the home, and only its storage links', () => {
    const media = {
      'photo.png': '/api/storage/abc?storageId=s1&token=t',
      'public.png': 'https://cdn.example.com/public.png',
      'note.txt': 'plain text',
    };
    expect(homeMediaLinks(media, 'https://vps1.example.com')).toEqual({
      'photo.png': 'https://vps1.example.com/api/storage/abc?storageId=s1&token=t',
      'public.png': 'https://cdn.example.com/public.png',
      'note.txt': 'plain text',
    });
    // The Local home's are the page's own, unchanged.
    expect(homeMediaLinks(media, '')).toBe(media);
  });

  test("a picture of the board reads the home's images through its transport, and still leaves other sites out", async () => {
    const client = remote(1);
    native.other = (args) =>
      args.path === '/api/storage/abc?storageId=s1' ? { status: 200, body: { picture: 'bytes' } } : null;
    const home = { origin: client.transport.origin, fetch: (path: string) => client.fetch(path) };
    const read = imageSource('https://vps1.example.com/api/storage/abc?storageId=s1', location.href, home);
    expect(read).toBeTruthy();
    const res = await read!();
    expect(res.status).toBe(200);
    const asked = native.calls.filter((c) => c.command === 'remote_home_fetch').slice(-1)[0].args;
    expect([asked.endpoint, asked.method, asked.path]).toEqual([
      'https://vps1.example.com',
      'GET',
      '/api/storage/abc?storageId=s1',
    ]);
    // Another site's picture cannot be read from here, and another home's is not this one's.
    expect(imageSource('https://cdn.example.com/x.png', location.href, home)).toBeNull();
    expect(imageSource('https://vps2.example.com/api/storage/abc', location.href, home)).toBeNull();
    expect(imageSource('https://vps1.example.com/api/storage/abc', location.href, null)).toBeNull();
    await client.close();
  });
});

/** Minimal IndexedDB stand-in that serialises readwrite transactions and rolls back on abort. */
function fakeIndexedDb() {
  const runs = new Map<string, unknown>();
  const chunks = new Map<string, unknown>();
  const cmpKey = (a: unknown, b: unknown): number => {
    if (Array.isArray(a) && Array.isArray(b)) {
      const len = Math.min(a.length, b.length);
      for (let i = 0; i < len; i++) {
        const d = cmpKey(a[i], b[i]);
        if (d !== 0) return d;
      }
      return a.length - b.length;
    }
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  };
  const inRange = (k: unknown, range: unknown) => {
    if (!range || typeof range !== 'object' || !('lower' in range)) return cmpKey(k, range) === 0;
    const r = range as { lower: unknown; upper: unknown; lowerOpen?: boolean; upperOpen?: boolean };
    const lo = cmpKey(k, r.lower);
    const hi = cmpKey(k, r.upper);
    return (r.lowerOpen ? lo > 0 : lo >= 0) && (r.upperOpen ? hi < 0 : hi <= 0);
  };
  const keyText = (k: unknown) => JSON.stringify(k);
  let tail = Promise.resolve();

  const db = {
    close: vi.fn(),
    onversionchange: null as null | (() => void),
    transaction: () => {
      const stagedRuns = new Map<string, unknown>();
      const stagedChunks = new Map<string, unknown>();
      let aborted = false;
      const ops: (() => void)[] = [];
      const tx = {
        error: null as DOMException | null,
        oncomplete: null as null | (() => void),
        onerror: null as null | (() => void),
        onabort: null as null | (() => void),
        abort() {
          aborted = true;
          tx.error = new DOMException('Aborted', 'AbortError');
        },
        objectStore(name: string) {
          const map = name === 'runs' ? stagedRuns : stagedChunks;
          return {
            get(key: unknown) {
              const req: { result: unknown; error: null; onsuccess?: () => void; onerror?: () => void } = {
                result: undefined,
                error: null,
              };
              ops.push(() => {
                if (aborted) return;
                req.result = map.get(keyText(key));
                req.onsuccess?.();
              });
              return req;
            },
            put(value: Record<string, unknown>) {
              ops.push(() => {
                if (aborted) return;
                const k = name === 'runs' ? value.key : [value.key, value.path, value.seq];
                map.set(keyText(k), structuredClone(value));
              });
              return {};
            },
            delete(target: unknown) {
              ops.push(() => {
                if (aborted) return;
                for (const k of [...map.keys()]) {
                  if (inRange(JSON.parse(k), target)) map.delete(k);
                }
              });
              return {};
            },
            getAllKeys(range: unknown) {
              const req: { result: unknown[]; error: null; onsuccess?: () => void; onerror?: () => void } = {
                result: [],
                error: null,
              };
              ops.push(() => {
                if (aborted) return;
                req.result = [...map.keys()].map((k) => JSON.parse(k)).filter((k) => inRange(k, range));
                req.onsuccess?.();
              });
              return req;
            },
          };
        },
      };
      const turn = tail.then(() => {
        for (const [k, v] of runs) stagedRuns.set(k, v);
        for (const [k, v] of chunks) stagedChunks.set(k, v);
        for (let i = 0; i < ops.length; i++) ops[i]();
        if (aborted) {
          tx.onabort?.();
        } else {
          runs.clear();
          chunks.clear();
          for (const [k, v] of stagedRuns) runs.set(k, v);
          for (const [k, v] of stagedChunks) chunks.set(k, v);
          tx.oncomplete?.();
        }
      });
      tail = turn.catch(() => {});
      return tx;
    },
  };
  return {
    runs,
    chunks,
    indexedDB: {
      open: () => {
        const req: { result: typeof db; onupgradeneeded?: () => void; onsuccess?: () => void } = { result: db };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    },
    IDBKeyRange: {
      bound: (lower: unknown, upper: unknown, lowerOpen = false, upperOpen = false) => ({
        lower,
        upper,
        lowerOpen,
        upperOpen,
      }),
    },
  };
}

describe("a removed home's staged exports (R2 #7)", () => {
  test('a late IndexedDB writer paused before its transaction cannot restore a removed home', async () => {
    const fake = fakeIndexedDb();
    let pauseFirstOpen = true;
    let openPaused!: () => void;
    let releaseOpen!: () => void;
    const paused = new Promise<void>((resolve) => (openPaused = resolve));
    const resumed = new Promise<void>((resolve) => (releaseOpen = resolve));
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req = fake.indexedDB.open();
        if (!pauseFirstOpen) return req;
        pauseFirstOpen = false;
        const held: { result: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = { result: req.result };
        openPaused();
        void resumed.then(() => held.onsuccess?.());
        return held;
      },
    });
    vi.stubGlobal('IDBKeyRange', fake.IDBKeyRange);

    const writer = indexedDbStaging();
    const remover = indexedDbStaging();
    const key = keyOf({ scope: 'personal', userId: 'u1' }, 'home_1');
    const pendingSave = writer.save({ key } as Run, [{ path: 'a.md', seq: 0, kind: 'text', text: 'secret' }]);
    await paused;

    // Another window marks and clears the home completely before the paused writer creates its transaction.
    markHomeRemoved('home_1');
    await forgetStagedExports(homeKeyPrefix('home_1'), remover);
    releaseOpen();

    await expect(pendingSave).rejects.toThrow('removed');
    expect([...fake.runs.keys()]).toEqual([]);
    expect([...fake.chunks.keys()]).toEqual([]);

    const broken = indexedDbStaging();
    broken.clearPrefix = async () => { throw new Error('blocked'); };
    await expect(forgetStagedExports(homeKeyPrefix('home_1'), broken)).rejects.toThrow('Could not delete unfinished exports');
  });

  test('closing the client or removing the home before download never triggers a download', async () => {
    const createdUrls = vi.fn(() => 'blob:test');
    const revokedUrls = vi.fn();
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: createdUrls, revokeObjectURL: revokedUrls }));

    // Case 1: client closes during an export whose build step has no remaining abort checks.
    const first = remote(1);
    setActiveHomeClient(first);
    const closeDuringPlan = vi.fn(async () => {
      await first.close();
      return { version: 1, scope: 'personal', workspace: null, tables: [] };
    });
    const target1 = { scope: 'personal' as const, userId: 'u1' };
    await startExport(target1, closeDuringPlan, { fresh: true });
    expect(createdUrls).not.toHaveBeenCalled();
    expect(exportViewOf(keyOf(target1, 'home_1'))).toEqual({ kind: 'idle', saved: null });

    // Case 2: another window marks the home removed without closing this client before download.
    const second = remote(2);
    setActiveHomeClient(second);
    const removeDuringPlan = vi.fn(async () => {
      const plan = { version: 1, scope: 'personal', workspace: null, tables: [] };
      queueMicrotask(() => markHomeRemoved('home_2'));
      return plan;
    });
    const target2 = { scope: 'personal' as const, userId: 'u2' };
    await startExport(target2, removeDuringPlan, { fresh: true });
    expect(createdUrls).not.toHaveBeenCalled();
    expect(exportViewOf(keyOf(target2, 'home_2'))).toEqual({ kind: 'idle', saved: null });
    await second.close();
  });

  test('are forgotten with it, and only its own', async () => {
    const staging = memoryStaging();
    const run = (key: string) => ({ key }) as unknown as Run;
    for (const key of [
      keyOf({ scope: 'personal', userId: 'u1' }, 'home_1'),
      'me:u1',
      keyOf({ scope: 'personal', userId: 'u1' }, 'home_2'),
    ])
      await staging.save(run(key), [{ path: 'a.md', seq: 0, kind: 'text', text: key }]);
    await forgetStagedExports(homeKeyPrefix('home_1'), staging);
    expect([...staging.runs.keys()].sort()).toEqual(['krnl.home.home_2:me:u1', 'me:u1']);
    expect([...staging.chunks.keys()].some((k) => k.startsWith('krnl.home.home_1:'))).toBe(false);
  });

  test('go when the person signs out of that home, and a browser that refuses does not undo the sign-out', async () => {
    const fake = fakeIndexedDb();
    vi.stubGlobal('indexedDB', fake.indexedDB);
    vi.stubGlobal('IDBKeyRange', fake.IDBKeyRange);
    const staging = indexedDbStaging();
    const mine = { scope: 'personal', userId: 'u1' } as const;
    for (const key of [keyOf(mine, 'home_1'), keyOf(mine, 'home_2'), keyOf(mine, 'local')])
      await staging.save({ key } as Run, [{ path: 'a.md', seq: 0, kind: 'text', text: key }]);
    await forgetHomeTyping('local');
    expect(fake.runs.size).toBe(3);
    await forgetHomeTyping('home_1');
    expect([...fake.runs.keys()].map(String).join()).not.toContain('home_1');
    expect(fake.runs.size).toBe(2);
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('blocked'); } });
    await expect(forgetHomeTyping('home_2')).resolves.toBeUndefined();
  });
});
