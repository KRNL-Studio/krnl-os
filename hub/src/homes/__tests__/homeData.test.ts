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
import { fileFetcher } from '../../export/controller';
import { keyOf } from '../../export/runner';
import { nativeGitHubToken } from '../../github/nativeGitHub';
import { uploadDocumentAttachment } from '../../knowledge/attachments';
import { setActiveHomeClient } from '../active';
import { clientFor, createHomeEnv } from '../connection';
import { profileHint } from '../localOnly';
import { markHomeRemoved, forgetHomeData, homeKeyPrefix, homeScopedKey } from '../scope';
import { homeMediaLinks } from '../links';
import { imageSource } from '../../boards/boardExport';
import { forgetStagedExports, memoryStaging, type Run } from '../../export/staging';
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

  test('late page, chat, issue and board writes cannot bring back a removed home', () => {
    const id = 'home_1';
    const storage = new MemoryStorage();
    const issue = parseDraft(JSON.stringify({ projectId: 'p', title: 'Review', savedAt: 1 }))!;
    const draft = { text: 'Review', question: false, mentions: [], unsent: [] };
    const board = new BoardOutbox('b1', () => new Promise<void>(() => {}), storage, id);
    markHomeRemoved(id, storage);
    forgetHomeData(id, storage);
    expect(writeBackup('d1', [{}], id, 1, storage)).toBe(false);
    writeChatDraft(chatDraftKey(id, 'me', 'room'), draft, 1, storage);
    expect(saveDraft(draftPrefix(id, 'w', 'me'), 'entry', issue, storage)).toBe(false);
    board.add([{ hid: 'h1', label: 'Move', op: '{}', inv: '{}' }]);
    board.dispose();
    expect(Array.from({ length: storage.length }, (_, i) => storage.key(i)).some((k) => k?.startsWith(homeKeyPrefix(id)))).toBe(false);
    expect(writeBackup('d1', [{}], 'home_2', 1, storage)).toBe(true);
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

describe("a removed home's staged exports (R2 #7)", () => {
  test('a late export cannot restore a removed home and failed clean-up is reported', async () => {
    const staging = memoryStaging();
    const key = keyOf({ scope: 'personal', userId: 'u1' }, 'home_1');
    markHomeRemoved('home_1');
    await expect(staging.save({ key } as Run)).rejects.toThrow('removed');
    staging.clearPrefix = async () => { throw new Error('blocked'); };
    await expect(forgetStagedExports(homeKeyPrefix('home_1'), staging)).rejects.toThrow('Could not delete unfinished exports');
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
});
