// The home registry: which addresses a remote home may have, what is kept in localStorage (never a token),
// adding, renaming, switching and removing homes with the Local home always there, and which home each
// window has open.
import { beforeEach, describe, expect, test } from 'vitest';
import { normalizeEndpoint } from '../endpoint';
import { ACTIVE_HOME_KEY, createHomeRegistry, HOMES_KEY, LAST_HOME_KEY, LOCAL_HOME } from '../registry';
import { checkToken, keychainVault } from '../vault';
import { fakeNative, MemoryStorage } from './fakes';

const TOKEN = 'vps-admin-token-0123456789abcdefghij';
let storage: MemoryStorage;
let session: MemoryStorage;
let ids = 0;
/** A window: the shared localStorage, and its own sessionStorage (`own`, this window's by default). */
const registry = (own: Storage = session, windowLabel?: string) =>
  createHomeRegistry(storage, {
    now: () => 1_700_000_000_000,
    newId: () => `home_${++ids}`,
    newAuthRef: () => `ref_${String(ids).padStart(12, '0')}`,
    session: own,
    windowLabel,
  });

beforeEach(() => {
  storage = new MemoryStorage();
  session = new MemoryStorage();
  ids = 0;
});

describe('remote home addresses', () => {
  test('https is required for any host but loopback, and only the origin is kept', () => {
    expect(normalizeEndpoint('https://krnl.example.com')).toEqual({ ok: true, url: 'https://krnl.example.com' });
    expect(normalizeEndpoint('  https://krnl.example.com///  ')).toEqual({ ok: true, url: 'https://krnl.example.com' });
    expect(normalizeEndpoint('HTTPS://KRNL.Example.COM:443/')).toEqual({ ok: true, url: 'https://krnl.example.com' });
    expect(normalizeEndpoint('https://krnl.example.com:8443')).toEqual({
      ok: true,
      url: 'https://krnl.example.com:8443',
    });
    const plain = normalizeEndpoint('http://krnl.example.com');
    expect(plain.ok).toBe(false);
    expect(!plain.ok && plain.error).toMatch(/https/);
    expect(normalizeEndpoint('http://10.0.0.5:8787').ok).toBe(false);
    expect(normalizeEndpoint('http://127.0.0.2:8787').ok).toBe(false);
    expect(normalizeEndpoint('http://localhost.example.com').ok).toBe(false);
  });

  test('plain http is allowed for 127.0.0.1, localhost and [::1] only, for testing a core by hand', () => {
    expect(normalizeEndpoint('http://127.0.0.1:8787/')).toEqual({ ok: true, url: 'http://127.0.0.1:8787' });
    expect(normalizeEndpoint('http://localhost:8787')).toEqual({ ok: true, url: 'http://localhost:8787' });
    expect(normalizeEndpoint('http://[::1]:8787')).toEqual({ ok: true, url: 'http://[::1]:8787' });
  });

  test('credentials, paths, queries and fragments are refused, not dropped', () => {
    for (const bad of [
      'https://admin:secret@krnl.example.com',
      'https://token@krnl.example.com',
      'https://krnl.example.com/api',
      'https://krnl.example.com/w/123',
      'https://krnl.example.com/?token=abc',
      'https://krnl.example.com/#token=abc',
      'krnl.example.com',
      'ftp://krnl.example.com',
      'javascript:alert(1)',
      '',
    ]) {
      expect(normalizeEndpoint(bad).ok, bad).toBe(false);
    }
  });
});

describe('the registry', () => {
  test('the Local home is always there, first, and cannot be removed or renamed', () => {
    const r = registry();
    expect(r.list()).toEqual([LOCAL_HOME]);
    expect(r.active()).toBe(LOCAL_HOME);
    expect(() => r.remove('local')).toThrow(/cannot be removed/);
    expect(() => r.rename('local', 'Laptop')).toThrow();
    r.add({ name: 'Work VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    expect(r.list()[0]).toBe(LOCAL_HOME);
  });

  test('adds, switches, renames and removes remote homes, and keeps them across loads', () => {
    const r = registry();
    const vps = r.add({
      name: '  Work   VPS ',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com/',
      authMode: 'token',
    });
    const cloud = r.add({
      name: 'Cloud',
      hostType: 'cloud',
      endpointUrl: 'https://me.krnlcloud.app',
      authMode: 'token',
    });
    expect(vps).toMatchObject({
      name: 'Work VPS',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
      addedAt: 1_700_000_000_000,
    });
    expect(vps.authRef).toMatch(/^ref_/);
    expect(r.list().map((h) => h.hostType)).toEqual(['local', 'vps', 'cloud']);

    let heard = 0;
    r.subscribe(() => heard++);
    r.setActive(vps.id);
    expect(r.active().id).toBe(vps.id);
    expect(heard).toBe(1);

    const again = registry();
    expect(again.list().map((h) => h.id)).toEqual(['local', vps.id, cloud.id]);
    expect(again.active().id).toBe(vps.id);

    r.rename(vps.id, 'ROG');
    expect(r.get(vps.id)?.name).toBe('ROG');
    expect(() => r.rename(vps.id, '   ')).toThrow(/name/);

    // Removing the open home opens Local.
    expect(r.remove(vps.id).id).toBe(vps.id);
    expect(r.active()).toBe(LOCAL_HOME);
    expect(
      registry()
        .list()
        .map((h) => h.id),
    ).toEqual(['local', cloud.id]);
  });

  test('refuses a bad address, a second home on the same server and an unknown home', () => {
    const r = registry();
    expect(() =>
      r.add({ name: 'Plain', hostType: 'vps', endpointUrl: 'http://vps.example.com', authMode: 'token' }),
    ).toThrow(/https/);
    r.add({ name: 'One', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    expect(() =>
      r.add({ name: 'Two', hostType: 'vps', endpointUrl: 'https://vps.example.com/', authMode: 'token' }),
    ).toThrow(/already/);
    expect(() => r.setActive('home_nope')).toThrow();
    expect(r.list()).toHaveLength(2);
  });

  test('no token is ever written to localStorage, and one written there by hand is dropped', async () => {
    const r = registry();
    const native = fakeNative();
    const vault = keychainVault(native);
    const vps = r.add({ name: 'Work', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    await vault.save(vps, TOKEN);
    r.setActive(vps.id);
    expect(storage.dump()).not.toContain(TOKEN);
    expect(session.dump()).not.toContain(TOKEN);
    expect(Object.keys(JSON.parse(storage.getItem(HOMES_KEY)!)[0]).sort()).toEqual([
      'addedAt',
      'authMode',
      'authRef',
      'endpointUrl',
      'hostType',
      'id',
      'name',
    ]);
    // The keychain has it, for the address it was saved with only (#5).
    expect(native.records.get(vps.authRef!)).toEqual({ endpoint: 'https://vps.example.com', token: TOKEN });
    expect(await vault.has(vps)).toBe(true);
    expect(await vault.has({ ...vps, endpointUrl: 'https://evil.example.com' })).toBe(false);

    // An older or tampered list: a token field, a plain-http home, the Local id and junk.
    storage.setItem(
      HOMES_KEY,
      JSON.stringify([
        { ...vps, token: TOKEN, password: 'x' },
        { id: 'home_http', name: 'Plain', hostType: 'vps', endpointUrl: 'http://vps.example.com', authMode: 'token' },
        { id: 'local', name: 'Fake local', hostType: 'vps', endpointUrl: 'https://x.example.com', authMode: 'token' },
        'junk',
      ]),
    );
    const read = registry();
    expect(read.list().map((h) => h.id)).toEqual(['local', vps.id]);
    expect(read.get(vps.id)).not.toHaveProperty('token');
    expect(storage.getItem(HOMES_KEY)).not.toContain(TOKEN);
    expect(session.getItem(ACTIVE_HOME_KEY)).toBe(vps.id);
  });

  test('an open home that is gone from storage falls back to Local', () => {
    session.setItem(ACTIVE_HOME_KEY, 'home_missing');
    storage.setItem(LAST_HOME_KEY, 'home_missing');
    expect(registry().active()).toBe(LOCAL_HOME);
  });

  test('each window has its own home open, and a new window opens the one last chosen (#12)', () => {
    const first = registry();
    const vps = first.add({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    const cloud = first.add({
      name: 'Cloud',
      hostType: 'cloud',
      endpointUrl: 'https://c.example.com',
      authMode: 'token',
    });
    first.setActive(vps.id);
    const secondSession = new MemoryStorage();
    const second = registry(secondSession);
    // A new window starts where the person last was.
    expect(second.active().id).toBe(vps.id);
    second.setActive(cloud.id);
    // Choosing a home in one window does not move the other, now or on its reload.
    expect(first.active().id).toBe(vps.id);
    expect(registry(session).active().id).toBe(vps.id);
    expect(registry(secondSession).active().id).toBe(cloud.id);
    // A window that chose Local keeps Local across a reload, whatever another window chose last.
    first.setActive('local');
    expect(registry(session).active()).toBe(LOCAL_HOME);
    expect(registry(secondSession).active().id).toBe(cloud.id);
    // And a new window opens Local now, the last choice made.
    expect(registry(new MemoryStorage()).active()).toBe(LOCAL_HOME);
    expect(storage.getItem(ACTIVE_HOME_KEY)).toBeNull();
  });

  test('desktop windows keep their own homes when relaunched with fresh sessions', () => {
    const first = registry(new MemoryStorage(), 'main-0');
    const vps = first.add({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    const second = registry(new MemoryStorage(), 'main-1');
    second.setActive(vps.id);

    expect(registry(new MemoryStorage(), 'main-0').active()).toBe(LOCAL_HOME);
    expect(registry(new MemoryStorage(), 'main-1').active().id).toBe(vps.id);
    expect(registry(new MemoryStorage(), 'main-2').active().id).toBe(vps.id);
  });

  test('an authRef names one home only: a second is refused, and a stored duplicate is dropped (#5)', () => {
    const r = registry();
    const vps = r.add({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    const twin = { ...vps, id: 'home_twin', endpointUrl: 'https://twin.example.com' };
    expect(() => r.insert(twin)).toThrow(/sign-in is already used/);
    storage.setItem(HOMES_KEY, JSON.stringify([vps, twin]));
    expect(
      registry()
        .list()
        .map((h) => h.id),
    ).toEqual(['local', vps.id]);
  });

  test('a home is drafted first and listed only when inserted, checked again then (#14)', () => {
    const r = registry();
    const draft = r.draft({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    expect(draft.authRef).toMatch(/^ref_/);
    // Nothing is listed or stored until it is inserted, so a token can be kept first.
    expect(r.list()).toEqual([LOCAL_HOME]);
    expect(storage.getItem(HOMES_KEY)).toBeNull();
    // Another window listed the same server meanwhile: the insert is refused.
    registry(new MemoryStorage()).add({
      name: 'Other',
      hostType: 'vps',
      endpointUrl: 'https://vps.example.com',
      authMode: 'token',
    });
    const fresh = registry();
    expect(() => fresh.insert(draft)).toThrow(/already one of your homes/);
    const ok = r.draft({ name: 'B', hostType: 'vps', endpointUrl: 'https://b.example.com', authMode: 'token' });
    expect(r.insert({ ...ok, token: 'x' } as never)).not.toHaveProperty('token');
  });

  test('a standalone WorkOS home cannot be labelled KRNL Cloud', () => {
    expect(() =>
      registry().add({ name: 'Cloud', hostType: 'cloud', endpointUrl: 'https://c.example.com', authMode: 'workos' }),
    ).toThrow(/self-hosted/);
  });

  test('a change storage will not keep is refused, not lost, and leaves the list as it was (R2 #7)', () => {
    const r = registry();
    const kept = r.add({ name: 'Kept', hostType: 'vps', endpointUrl: 'https://kept.example.com', authMode: 'token' });
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (key: string, value: string) => {
      if (key === HOMES_KEY) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      setItem(key, value);
    };
    const home = r.draft({ name: 'Full', hostType: 'vps', endpointUrl: 'https://full.example.com', authMode: 'token' });
    expect(() => r.insert(home)).toThrow(/would not keep the change/);
    expect(() => r.rename(kept.id, 'Renamed')).toThrow(/would not keep the change/);
    expect(() => r.remove(kept.id)).toThrow(/would not keep the change/);
    expect(r.list().map((h) => h.name)).toEqual(['Local', 'Kept']);
    storage.setItem = setItem;
    expect(
      registry()
        .list()
        .map((h) => h.name),
    ).toEqual(['Local', 'Kept']);
  });

  test('a WorkOS home needs a saved sign-in', () => {
    const r = registry();
    const home = r.draft({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    expect(() => r.insert({ ...home, authMode: 'workos', authRef: undefined })).toThrow(/WorkOS/);
    expect(r.list()).toHaveLength(1);
  });

  test("forgetting a home's token names its address, and the native side checks it (R2 #7)", async () => {
    const native = fakeNative();
    const vault = keychainVault(native);
    const r = registry();
    const home = r.add({ name: 'VPS', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    await vault.save(home, TOKEN);
    await expect(vault.forget({ ...home, endpointUrl: 'https://evil.example.com' })).rejects.toThrow(/another address/);
    expect(native.records.has(home.authRef!)).toBe(true);
    await vault.forget(home);
    expect(native.calls.filter((c) => c.command === 'remote_home_forget').slice(-1)[0]?.args).toEqual({
      authRef: home.authRef,
      endpoint: 'https://vps.example.com',
    });
    expect(native.records.size).toBe(0);
  });

  test('tokens are checked before they are kept', () => {
    expect(() => checkToken('')).toThrow();
    expect(() => checkToken('short')).toThrow(/short/);
    expect(() => checkToken('has spaces in it but is long enough')).toThrow();
    expect(checkToken(`  ${TOKEN}  `)).toBe(TOKEN);
  });
});
