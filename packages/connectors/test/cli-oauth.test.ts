import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, type CliIO } from '../src/cli.js';
import { CALENDARLIST_READONLY_SCOPE, GOOGLE_SCOPES, GoogleOAuthError, INVALID_GRANT_HINT, type PkceFlowOptions } from '../src/runtime/google-oauth.js';
import { Vault } from '../src/runtime/vault.js';
import { keyProvider, MASTER_HEX, tempDir } from './helpers/setup.js';

let tmp: ReturnType<typeof tempDir>;
beforeEach(() => {
  tmp = tempDir();
});
afterEach(() => tmp.cleanup());

const CLIENT_SECRET = 'GOCSPX-cli-client-secret-0001';
const REFRESH = '1//cli-refresh-token-0001';

function io(oauth: CliIO['oauth'], onErr?: (s: string) => void) {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIO = {
    stdin: Readable.from([]),
    stdout: { write: (s: string) => out.push(s) },
    stderr: {
      write: (s: string) => {
        err.push(s);
        onErr?.(s);
      },
    },
    env: { KRNL_CONNECTORS_KEY_HEX: MASTER_HEX, KRNL_CONNECTORS_DATA_DIR: tmp.dir, KRNL_WORKSPACE_ID: 'ws_cli' },
    oauth,
  };
  return { io: value, text: () => out.join(''), errors: () => err.join('') };
}

const vault = () => Vault.open({ dataDir: tmp.dir, workspaceId: 'ws_cli', keyProvider: keyProvider() });
const clientFile = (content: unknown) => {
  const p = join(tmp.dir, 'client_secret.json');
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
  return p;
};

describe('oauth google', () => {
  it('Round 1 #8: signs each connector in separately, with only its own scope, and stores each token', async () => {
    const seen: PkceFlowOptions[] = [];
    const t = io({
      flow: async (o) => {
        seen.push(o);
        await o.openUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x');
        return { refreshToken: `${REFRESH}-${seen.length}`, scope: o.scopes.join(' ') };
      },
    });
    const file = clientFile({ installed: { client_id: 'client-9.apps.googleusercontent.com', client_secret: CLIENT_SECRET, redirect_uris: ['http://localhost'] } });
    expect(await main(['oauth', 'google', '--client-file', file], t.io)).toBe(0);
    expect(seen.map((o) => o.scopes)).toEqual([[GOOGLE_SCOPES.gmail], [GOOGLE_SCOPES.calendar, CALENDARLIST_READONLY_SCOPE]]);
    expect(seen[0]).toMatchObject({ clientId: 'client-9.apps.googleusercontent.com', clientSecret: CLIENT_SECRET });
    expect(t.errors()).toContain('https://accounts.google.com/o/oauth2/v2/auth?client_id=x');
    expect(t.text()).toContain('Stored the Google refresh token for gmail.');
    expect(t.text()).toContain('Stored the Google refresh token for calendar.');
    expect(t.text()).toContain('In production');
    expect(t.text() + t.errors()).not.toContain(REFRESH);
    expect(t.text() + t.errors()).not.toContain(CLIENT_SECRET);
    const v = await vault();
    for (const [i, c] of ['gmail', 'calendar'].entries()) {
      expect(await v.get(c, 'refresh_token')).toBe(`${REFRESH}-${i + 1}`);
      expect(await v.get(c, 'client_secret')).toBe(CLIENT_SECRET);
      expect(await v.get(c, 'client_id')).toBe('client-9.apps.googleusercontent.com');
    }
  });

  it('Round 1 #8: relinking with a client that has no secret replaces the whole credential, dropping the stale secret', async () => {
    const v = await vault();
    await v.setMany('gmail', { client_id: 'client-old.apps.googleusercontent.com', client_secret: 'GOCSPX-stale-secret-0001', refresh_token: '1//old-refresh-token' });
    v.close();
    const t = io({ flow: async (o) => ({ refreshToken: REFRESH, scope: o.scopes.join(' ') }) });
    const file = clientFile({ installed: { client_id: 'client-new.apps.googleusercontent.com' } });
    expect(await main(['oauth', 'google', '--scopes', 'gmail', '--client-file', file], t.io)).toBe(0);
    const after = await vault();
    expect(await after.get('gmail', 'client_id')).toBe('client-new.apps.googleusercontent.com');
    expect(after.has('gmail', 'client_secret')).toBe(false);
    expect(await after.get('gmail', 'refresh_token')).toBe(REFRESH);
    // A failed sign-in for one connector leaves its stored credential exactly as it was.
    after.close();
    const failing = io({
      flow: async () => {
        throw new GoogleOAuthError('Google did not grant every scope asked for during sign-in');
      },
    });
    expect(await main(['oauth', 'google', '--scopes', 'gmail', '--client-file', clientFile({ installed: { client_id: 'client-x.apps.googleusercontent.com', client_secret: CLIENT_SECRET } })], failing.io)).toBe(1);
    const last = await vault();
    expect(await last.get('gmail', 'client_id')).toBe('client-new.apps.googleusercontent.com');
    expect(last.has('gmail', 'client_secret')).toBe(false);
  });

  it('uses a client already in the vault, and only the connectors asked for', async () => {
    const v = await vault();
    await v.set('gmail', 'client_id', 'client-vault.apps.googleusercontent.com');
    v.close();
    const seen: PkceFlowOptions[] = [];
    const t = io({ flow: async (o) => (seen.push(o), { refreshToken: REFRESH, scope: GOOGLE_SCOPES.gmail }) });
    expect(await main(['oauth', 'google', '--scopes', 'gmail'], t.io)).toBe(0);
    expect(seen[0]).toMatchObject({ clientId: 'client-vault.apps.googleusercontent.com', clientSecret: undefined, scopes: [GOOGLE_SCOPES.gmail] });
    const after = await vault();
    expect(await after.get('gmail', 'refresh_token')).toBe(REFRESH);
    expect(after.has('calendar', 'refresh_token')).toBe(false);
  });

  it('refuses bad scopes, a missing client and an unreadable client file, without echoing them', async () => {
    const flow = async () => ({ refreshToken: REFRESH, scope: '' });
    const cases: Array<[string[], string, number]> = [
      [['oauth', 'google', '--scopes', 'drive'], '--scopes takes gmail, calendar, or both', 2],
      [['oauth', 'google'], 'No Google OAuth client', 2],
      [['oauth', 'github'], 'Usage: oauth google', 2],
      [['oauth', 'google', '--client-file', clientFile(`{"installed": {"client_secret": "${CLIENT_SECRET}"`)], 'The --client-file is not valid JSON', 2],
      [['oauth', 'google', '--client-file', join(tmp.dir, 'missing.json')], 'Failed to read the --client-file (ENOENT)', 2],
    ];
    for (const [argv, want, code] of cases) {
      const t = io({ flow });
      expect(await main(argv, t.io)).toBe(code);
      expect(t.errors()).toContain(want);
      expect(t.errors()).not.toContain(CLIENT_SECRET);
      expect(t.errors()).not.toContain('drive');
    }
  });

  it('reports a failed sign-in with its fixed message and stores nothing', async () => {
    const t = io({
      flow: async () => {
        throw new GoogleOAuthError(INVALID_GRANT_HINT, 'invalid_grant');
      },
    });
    const file = clientFile({ installed: { client_id: 'client-9.apps.googleusercontent.com', client_secret: CLIENT_SECRET } });
    expect(await main(['oauth', 'google', '--client-file', file], t.io)).toBe(1);
    expect(t.errors()).toContain('"Testing" mode');
    expect(t.errors()).not.toContain(CLIENT_SECRET);
    expect((await vault()).refs()).toEqual([]);
  });

  it('runs the real loopback flow end to end', async () => {
    let exchanged: URLSearchParams | undefined;
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      exchanged = new URLSearchParams(String(init?.body));
      return new Response(JSON.stringify({ refresh_token: REFRESH, scope: `${GOOGLE_SCOPES.calendar} ${CALENDARLIST_READONLY_SCOPE}` }), { status: 200 });
    }) as typeof fetch;
    let browser: Promise<Response> | undefined;
    const t = io({ fetchImpl, resolve: async () => [{ address: '142.250.0.1', family: 4 }], timeoutMs: 5000 }, (s) => {
      const m = /(https:\/\/accounts\.google\.com\S+)/.exec(s);
      if (!m) return;
      const u = new URL(m[1]!);
      // The "browser" follows Google's redirect back to the loopback listener.
      browser = fetch(`${u.searchParams.get('redirect_uri')}?state=${u.searchParams.get('state')}&code=4/cli-code`);
    });
    const file = clientFile({ installed: { client_id: 'client-9.apps.googleusercontent.com', client_secret: CLIENT_SECRET } });
    expect(await main(['oauth', 'google', '--scopes', 'calendar', '--client-file', file], t.io)).toBe(0);
    expect((await browser!).status).toBe(200);
    expect(exchanged?.get('code')).toBe('4/cli-code');
    expect(await (await vault()).get('calendar', 'refresh_token')).toBe(REFRESH);
  });
});
