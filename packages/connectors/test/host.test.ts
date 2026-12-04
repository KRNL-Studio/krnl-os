// `krnl-connectors host`, as the KRNL OS desktop app runs it, and the config traps the 2026-12-04
// audit found: a connector config not nested under "connectors" was dropped without a word, and
// the GitHub connector would not load without usdToInrRate, quietly. Both now fail loudly.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliIO } from '../src/cli.js';
import { parseGithubConfig } from '../src/connectors/github.js';
import { parseConfig } from '../src/runtime/config.js';
import { Vault } from '../src/runtime/vault.js';
import { parseBootstrap } from '../src/host.js';
import { fakeStripe, upstreamFetch } from './helpers/fake-apis.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { fakeGithub, keyProvider, MASTER_HEX, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

// Dummy values only: none of these reach a real provider.
const PAT = 'github_pat_dummy_for_tests_0000000001';
const STRIPE_KEY = 'rk_test_dummyForTests000000000001';
const ADMIN = 'host-admin-token-dummy-0123456789abcdef';

function io(stdin: string | Readable = '') {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIO = {
    stdin: typeof stdin === 'string' ? Readable.from([Buffer.from(stdin)]) : stdin,
    stdout: { write: (s: string) => out.push(s) },
    stderr: { write: (s: string) => err.push(s) },
    env: { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX, KRNL_CONNECTORS_DATA_DIR: tmp.dir, KRNL_WORKSPACE_ID: 'ws_cli' },
  };
  return { io: value, out, err, text: () => out.join(''), errors: () => err.join('') };
}

describe('config validation', () => {
  it('refuses a connector written at the top level, and says where it goes', () => {
    expect(() => parseConfig({ workspaceId: 'ws', krnlUrl: 'https://os.krnl.test', github: { config: {} } }, ['github'])).toThrow(
      'Config has "github" at the top level: connector settings go under "connectors"',
    );
    expect(() => parseConfig({ workspaceId: 'ws', krnlUrl: 'https://os.krnl.test', conectors: {} })).toThrow('Config has "conectors", which is not a setting');
  });

  it('refuses connector settings outside "config"', () => {
    expect(() => parseConfig({ workspaceId: 'ws', krnlUrl: 'https://os.krnl.test', connectors: { github: { owner: 'acme' } } })).toThrow(
      'The "github" connector has settings outside "config"',
    );
    expect(() => parseConfig({ workspaceId: 'ws', krnlUrl: 'https://os.krnl.test', connectors: { github: { enabled: 'yes' } } })).toThrow('not true or false');
  });

  it('never quotes back a key that looks like a pasted secret', () => {
    let message = '';
    try {
      parseConfig({ workspaceId: 'ws', krnlUrl: 'https://os.krnl.test', 'ghp_secret value pasted here!': 1 });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('Config has a key');
    expect(message).not.toContain('ghp_secret');
  });

  it('says GitHub needs usdToInrRate, and how to give it', () => {
    expect(() => parseGithubConfig({ owner: 'acme' })).toThrow('github: usdToInrRate is required. GitHub bills in US dollars and the ledger is kept in INR');
    expect(() => parseGithubConfig({ owner: 'acme', usdToInrRate: -1 })).toThrow('usdToInrRate must be a positive number');
    expect(parseGithubConfig({ owner: 'acme', currency: 'USD' }).usdToInrRate).toBe(1);
    expect(parseGithubConfig({ owner: 'acme', usdToInrRate: 84 }).usdToInrRate).toBe(84);
  });
});

describe('link and sync fail loudly', () => {
  let krnl: MockKrnl;
  beforeEach(async () => {
    krnl = await startMockKrnl();
  });
  afterEach(() => krnl.close());

  it('refuses a --config file whose connector is not under "connectors"', async () => {
    const file = join(tmp.dir, 'flat.json');
    writeFileSync(file, JSON.stringify({ github: { enabled: true, config: { owner: 'acme', usdToInrRate: 84 } } }));
    const t = io(`${krnl.workspaceKey}\n`);
    expect(await main(['link', '--url', krnl.url, '--config', file], t.io)).toBe(1);
    expect(t.errors()).toContain('Config has "github" at the top level');
  });

  it('refuses to link a GitHub connector with no usdToInrRate', async () => {
    const file = join(tmp.dir, 'norate.json');
    writeFileSync(file, JSON.stringify({ connectors: { github: { enabled: true, config: { owner: 'acme' } } } }));
    const t = io(`${krnl.workspaceKey}\n`);
    expect(await main(['link', '--url', krnl.url, '--config', file], t.io)).toBe(1);
    expect(t.errors()).toContain('A connector would not load: github: usdToInrRate is required');
  });

  it('makes sync --once fail when a configured connector did not load', async () => {
    expect(await main(['link', '--url', krnl.url], io(`${krnl.workspaceKey}\n`).io)).toBe(0);
    // A config edited by hand after linking: GitHub enabled with no rate.
    const path = join(tmp.dir, 'connectors', 'ws_cli', 'config.json');
    const cfg = JSON.parse(readFileSync(path, 'utf8'));
    cfg.connectors.github = { enabled: true, config: { owner: 'acme' } };
    writeFileSync(path, JSON.stringify(cfg));
    const t = io();
    expect(await main(['sync', '--once'], t.io)).toBe(1);
    expect(t.errors()).toContain('krnl-connectors: github did not load: github: usdToInrRate is required');
  });
});

describe('host', () => {
  let krnl: MockKrnl;
  beforeEach(async () => {
    krnl = await startMockKrnl();
  });
  afterEach(() => krnl.close());

  const bootstrap = (extra: Record<string, unknown> = {}) => ({
    masterKey: MASTER_HEX,
    workspaceId: 'ws_host',
    krnlUrl: krnl.url,
    workspaceKey: krnl.workspaceKey,
    adminToken: ADMIN,
    project: 'Finance',
    connectors: {
      github: { enabled: true, config: { owner: 'acme', ownerType: 'org', usdToInrRate: 84 } },
      stripe: { enabled: true, config: { usdToInrRate: 84 } },
      'burn-alerts': { enabled: true, config: { usdToInrRate: 84 } },
    },
    secrets: { github: { pat: PAT }, stripe: { api_key: STRIPE_KEY } },
    ...extra,
  });

  /** Starts `host` with stdin kept open, as the desktop app does, and waits for its ready line. */
  async function start(boot: unknown) {
    const stdin = new PassThrough();
    const t = io(stdin);
    const github = fakeGithub();
    const stripe = fakeStripe();
    const upstream = upstreamFetch({ stripe });
    t.io.sidecar = {
      egressFetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        return url.hostname === 'api.github.com' ? github.fetch(input, init) : upstream.fetch(input, init);
      }) as typeof fetch,
      egressResolve: async () => [{ address: '93.184.216.34', family: 4 }],
      wakeJitterMs: 0,
      tickMs: 3_600_000,
    };
    t.io.host = { untilSignalled: () => new Promise(() => {}) };
    const exited = main(['host', '--data-dir', tmp.dir], t.io);
    stdin.write(JSON.stringify(boot) + '\n');
    const ready = await new Promise<{ admin: number; webhook: number }>((resolve, reject) => {
      const check = setInterval(() => {
        const line = t.text().split('\n').find((l) => l.startsWith('{'));
        if (line) {
          clearInterval(check);
          resolve(JSON.parse(line));
        }
      }, 5);
      void exited.then((code) => {
        clearInterval(check);
        reject(new Error(`host exited ${code}: ${t.errors()}`));
      });
    });
    return { stdin, t, ready, exited, github };
  }

  const admin = (port: number, path: string, method = 'GET', token?: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('runs from one line on stdin, keeps secrets in the vault only, and stops when stdin closes', async () => {
    const { stdin, t, ready, exited, github } = await start(bootstrap());
    expect(ready.admin).toBeGreaterThan(0);

    const vault = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_host', keyProvider: keyProvider() });
    expect(await vault.get('github', 'pat')).toBe(PAT);
    expect(await vault.get('stripe', 'api_key')).toBe(STRIPE_KEY);
    vault.close();
    const config = readFileSync(join(tmp.dir, 'connectors', 'ws_host', 'config.json'), 'utf8');
    expect(JSON.parse(config)).toMatchObject({ workspaceId: 'ws_host', project: 'Finance', admin: { port: 0 }, webhook: { host: '127.0.0.1', port: 0 } });

    const status = await (await admin(ready.admin, '/admin/status')).json();
    expect(status.connectors.map((c: { id: string; loaded: boolean }) => [c.id, c.loaded])).toEqual([
      ['github', true],
      ['stripe', true],
      ['burn-alerts', true],
    ]);

    // Sync now: started in the background, read back from the status.
    expect((await admin(ready.admin, '/admin/sync?connector=github', 'POST')).status).toBe(401);
    const sync = await admin(ready.admin, '/admin/sync?connector=github', 'POST', ADMIN);
    expect(sync.status).toBe(202);
    expect(await sync.json()).toEqual({ started: 1 });
    expect((await admin(ready.admin, '/admin/sync?connector=gmail', 'POST', ADMIN)).status).toBe(404);
    await expect
      .poll(async () => (await (await admin(ready.admin, '/admin/status')).json()).connectors[0].streams[0].lastSuccessAt, { timeout: 5_000 })
      .not.toBeNull();
    expect(github.calls.some((c) => c.auth === `Bearer ${PAT}`)).toBe(true);

    stdin.end();
    expect(await exited).toBe(0);
    const everything = [t.text(), t.errors(), config, krnl.bodies.join()].join('\n');
    for (const secret of [PAT, STRIPE_KEY, ADMIN, krnl.workspaceKey, MASTER_HEX]) expect(everything).not.toContain(secret);
  });

  it('removes a secret the host no longer gives, and reports a connector that will not load', async () => {
    const first = await start(bootstrap());
    first.stdin.end();
    expect(await first.exited).toBe(0);

    const boot = bootstrap({
      connectors: { github: { enabled: true, config: { owner: 'acme' } }, stripe: { enabled: true, config: {} } },
      secrets: { github: { pat: PAT } },
    });
    const second = await start(boot);
    const status = await (await admin(second.ready.admin, '/admin/status')).json();
    expect(status.connectors.find((c: { id: string }) => c.id === 'github').error).toContain('usdToInrRate is required');
    const vault = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_host', keyProvider: keyProvider() });
    expect(vault.has('stripe', 'api_key')).toBe(false);
    vault.close();
    second.stdin.end();
    expect(await second.exited).toBe(0);
  });

  it('deletes the keys of a connector the host no longer names', async () => {
    const first = await start(bootstrap());
    first.stdin.end();
    expect(await first.exited).toBe(0);

    const { stripe: _removed, ...connectors } = bootstrap().connectors;
    const second = await start(bootstrap({ connectors, secrets: { github: { pat: PAT } } }));
    const vault = await Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_host', keyProvider: keyProvider() });
    expect(vault.has('stripe', 'api_key')).toBe(false);
    expect(await vault.get('github', 'pat')).toBe(PAT);
    expect(vault.has('krnl', 'workspace-key')).toBe(true);
    vault.close();
    second.stdin.end();
    expect(await second.exited).toBe(0);
  });

  it('refuses a bad bootstrap without repeating what it was given', async () => {
    const cases: Array<[unknown, string]> = [
      ['not json', 'not valid JSON'],
      [{ ...bootstrap(), masterKey: 'zz' }, 'masterKey of 64 hex characters'],
      [{ ...bootstrap(), adminToken: 'short' }, 'adminToken of at least 32 characters'],
      [{ ...bootstrap(), extra: PAT }, 'a field the sidecar does not know'],
      [{ ...bootstrap(), connectors: { github: { owner: 'acme' } } }, 'has settings outside "config"'],
    ];
    for (const [boot, message] of cases) {
      const t = io(`${typeof boot === 'string' ? boot : JSON.stringify(boot)}\n`);
      expect(await main(['host', '--data-dir', tmp.dir], t.io)).toBe(2);
      expect(t.errors()).toContain(message);
      expect(t.errors()).not.toContain(PAT);
      expect(t.errors()).not.toContain(MASTER_HEX);
    }
    expect(() => parseBootstrap('{"masterKey":1,"connectors":{}}')).toThrow('masterKey');
    const none = io('');
    expect(await main(['host', '--data-dir', tmp.dir], none.io)).toBe(2);
    expect(none.errors()).toContain('No settings were given on stdin');
    expect(await main(['host'], io('').io)).toBe(2);
  });
});
