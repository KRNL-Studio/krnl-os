// The home registry: which addresses a remote home may have, what is kept in localStorage (never a token),
// and adding, renaming, switching and removing homes with the Local home always there.
import { beforeEach, describe, expect, test } from 'vitest';
import { normalizeEndpoint } from '../endpoint';
import { ACTIVE_HOME_KEY, createHomeRegistry, HOMES_KEY, LOCAL_HOME } from '../registry';
import { checkToken, memoryVault } from '../vault';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(i: number) {
    return [...this.map.keys()][i] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
  dump() {
    return [...this.map.values()].join('\n');
  }
}

const TOKEN = 'vps-admin-token-0123456789abcdefghij';
let storage: MemoryStorage;
let ids = 0;
const registry = () =>
  createHomeRegistry(storage, {
    now: () => 1_700_000_000_000,
    newId: () => `home_${++ids}`,
    newAuthRef: () => `ref_${String(ids).padStart(12, '0')}`,
  });

beforeEach(() => {
  storage = new MemoryStorage();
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
    const cloud = r.add({ name: 'Cloud', hostType: 'cloud', endpointUrl: 'https://me.krnl.cloud', authMode: 'workos' });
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
    const vault = memoryVault();
    const vps = r.add({ name: 'Work', hostType: 'vps', endpointUrl: 'https://vps.example.com', authMode: 'token' });
    await vault.save(vps, TOKEN);
    r.setActive(vps.id);
    expect(storage.dump()).not.toContain(TOKEN);
    expect(Object.keys(JSON.parse(storage.getItem(HOMES_KEY)!)[0]).sort()).toEqual([
      'addedAt',
      'authMode',
      'authRef',
      'endpointUrl',
      'hostType',
      'id',
      'name',
    ]);
    expect(vault.tokenFor(vps)).toBe(TOKEN);
    // The token answers only for the address it was saved with.
    expect(vault.tokenFor({ ...vps, endpointUrl: 'https://evil.example.com' })).toBeNull();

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
    expect(storage.getItem(ACTIVE_HOME_KEY)).toBe(vps.id);
  });

  test('an open home that is gone from storage falls back to Local', () => {
    storage.setItem(ACTIVE_HOME_KEY, 'home_missing');
    expect(registry().active()).toBe(LOCAL_HOME);
  });

  test('tokens are checked before they are kept', () => {
    expect(() => checkToken('')).toThrow();
    expect(() => checkToken('short')).toThrow(/short/);
    expect(() => checkToken('has spaces in it but is long enough')).toThrow();
    expect(checkToken(`  ${TOKEN}  `)).toBe(TOKEN);
  });
});
