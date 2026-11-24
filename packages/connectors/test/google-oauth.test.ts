import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createEgressFetch } from '../src/runtime/egress.js';
import { checkGrantedScopes, GOOGLE_SCOPES, GoogleOAuthError, onFlushed, GoogleTokenSource, googleFetch, pkcePair, REFRESH_EARLY_MS, sameString, startGooglePkceFlow } from '../src/runtime/google-oauth.js';
import { Redactor } from '../src/runtime/redact.js';
import { fakeToken, upstreamFetch } from './helpers/fake-apis.js';

const publicDns = async () => [{ address: '142.250.0.1', family: 4 }];

/** Raw bytes to the loopback listener (repeated headers and all); the status of its answer. */
function rawLines(port: number, text: string): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, '127.0.0.1', () => sock.write(text));
    let got = '';
    sock.on('data', (c) => (got += c.toString('latin1')));
    sock.on('end', () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(got);
      resolve({ status: m ? Number(m[1]) : 0, body: got.slice(got.indexOf('\r\n\r\n') + 4), headers: {} });
    });
    sock.on('error', reject);
  });
}

/** A raw GET to the loopback listener, with any Host header. */
function rawGet(port: number, path: string, host = `127.0.0.1:${port}`, method = 'GET'): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('PKCE', () => {
  it('pairs a 43-character verifier with its S256 challenge', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
    expect(pkcePair().verifier).not.toBe(verifier);
    expect(sameString('abc', 'abc')).toBe(true);
    expect(sameString('abc', 'abd')).toBe(false);
    expect(sameString('abc', 'abcd')).toBe(false);
    expect(sameString('', '')).toBe(false);
  });
});

describe('the loopback sign-in', () => {
  function setup(tokenBody: Record<string, unknown> = { refresh_token: '1//fake-refresh-token-0001', access_token: 'ya29.x-access-token', scope: GOOGLE_SCOPES.gmail, expires_in: 3599 }, status = 200) {
    const exchanges: URLSearchParams[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe('https://oauth2.googleapis.com/token');
      exchanges.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify(tokenBody), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return { exchanges, fetchImpl };
  }

  it('checks state, path, method and Host, never reflects the query, exchanges the code with the verifier, and closes', async () => {
    const { exchanges, fetchImpl } = setup();
    let authUrl!: URL;
    let port = 0;
    const probes: Array<{ status: number; body: string }> = [];
    let opened!: Promise<void>;
    const result = await startGooglePkceFlow({
      clientId: 'client-123.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-client-secret-value',
      scopes: [GOOGLE_SCOPES.gmail],
      fetchImpl,
      resolve: publicDns,
      onListening: (p) => (port = p),
      openUrl: (url) => {
        opened = (async () => {
          authUrl = new URL(url);
          const state = authUrl.searchParams.get('state')!;
          probes.push(await rawGet(port, `/callback?state=wrong&code=4/abc`));
          probes.push(await rawGet(port, `/other?state=${state}&code=4/abc`));
          probes.push(await rawGet(port, `/callback?state=${state}&code=4/abc`, `127.0.0.1:${port}`, 'POST'));
          probes.push(await rawGet(port, `/callback?state=${state}&code=4/abc`, 'evil.example'));
          probes.push(await rawGet(port, `/callback?state=${state}&error=access_denied`, `attacker.test:${port}`));
          // Round 1 #9: only 127.0.0.1 (not localhost), the raw path exactly, one Host header, few headers.
          probes.push(await rawGet(port, `/callback?state=${state}&code=4/abc`, `localhost:${port}`));
          probes.push(await rawGet(port, `/callback/?state=${state}&code=4/abc`));
          probes.push(await rawGet(port, `//callback?state=${state}&code=4/abc`));
          probes.push(await rawGet(port, `/%63allback?state=${state}&code=4/abc`));
          probes.push(await rawGet(port, `/x/../callback?state=${state}&code=4/abc`));
          probes.push(await rawLines(port, `GET /callback?state=${state}&code=4/abc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`));
          probes.push(
            await rawLines(port, `GET /callback?state=${state}&code=4/abc HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${Array.from({ length: 70 }, (_, i) => `X-H${i}: v\r\n`).join('')}Connection: close\r\n\r\n`),
          );
          // Finally the real redirect, with a code that tries to inject markup.
          probes.push(await rawGet(port, `/callback?state=${state}&code=${encodeURIComponent('4/0Ab<script>alert(1)</script>')}&scope=x`));
        })();
      },
    });
    await opened;
    expect(result).toEqual({ refreshToken: '1//fake-refresh-token-0001', scope: GOOGLE_SCOPES.gmail });
    expect(probes.map((p) => p.status)).toEqual([400, 404, 405, 400, 400, 400, 404, 404, 404, 404, 400, 431, 200]);
    for (const p of probes) expect(p.body).not.toMatch(/script|4\/0Ab|access_denied|wrong/);
    expect(probes.at(-1)!.body).toContain('Signed in');

    expect(authUrl.origin + authUrl.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(authUrl.searchParams)).toMatchObject({
      client_id: 'client-123.apps.googleusercontent.com',
      redirect_uri: `http://127.0.0.1:${port}/callback`,
      response_type: 'code',
      scope: GOOGLE_SCOPES.gmail,
      code_challenge_method: 'S256',
      access_type: 'offline',
      prompt: 'consent',
    });
    expect(authUrl.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authUrl.searchParams.has('client_secret')).toBe(false);

    expect(exchanges).toHaveLength(1);
    const form = exchanges[0]!;
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('code')).toBe('4/0Ab<script>alert(1)</script>');
    expect(form.get('redirect_uri')).toBe(`http://127.0.0.1:${port}/callback`);
    expect(form.get('client_secret')).toBe('GOCSPX-client-secret-value');
    expect(createHash('sha256').update(form.get('code_verifier')!).digest('base64url')).toBe(authUrl.searchParams.get('code_challenge'));
    // The listener is gone.
    await expect(rawGet(port, '/callback')).rejects.toThrow();
  });

  it('ends on an error Google sends back (with the right state), and tears the listener down', async () => {
    const { fetchImpl } = setup();
    let port = 0;
    const flow = startGooglePkceFlow({
      clientId: 'client-123.apps.googleusercontent.com',
      scopes: [GOOGLE_SCOPES.calendar],
      fetchImpl,
      resolve: publicDns,
      onListening: (p) => (port = p),
      openUrl: async (url) => {
        const state = new URL(url).searchParams.get('state')!;
        await rawGet(port, `/callback?state=${state}&error=access_denied`);
      },
    });
    await expect(flow).rejects.toThrow('Google sign-in did not complete (access_denied)');
    await expect(rawGet(port, '/callback')).rejects.toThrow();
  });

  it('times out, refuses an answer without a refresh token or a scope, and never quotes Google', async () => {
    let port = 0;
    await expect(
      startGooglePkceFlow({ clientId: 'client-123.apps.googleusercontent.com', scopes: ['s'], timeoutMs: 50, resolve: publicDns, onListening: (p) => (port = p), openUrl: () => {} }),
    ).rejects.toThrow('Timed out');
    await expect(rawGet(port, '/callback')).rejects.toThrow();

    const go = (tokenBody: Record<string, unknown>, status = 200, scopes: string[] = [GOOGLE_SCOPES.gmail]) => {
      const { fetchImpl } = setup(tokenBody, status);
      let p = 0;
      return startGooglePkceFlow({
        clientId: 'client-123.apps.googleusercontent.com',
        scopes,
        fetchImpl,
        resolve: publicDns,
        onListening: (x) => (p = x),
        openUrl: async (url) => void (await rawGet(p, `/callback?state=${new URL(url).searchParams.get('state')}&code=4/ok`)),
      });
    };
    await expect(go({ access_token: 'ya29.only-access' })).rejects.toThrow('did not return a refresh token');
    await expect(go({ refresh_token: '1//refresh-token-x', scope: GOOGLE_SCOPES.gmail }, 200, [GOOGLE_SCOPES.gmail, GOOGLE_SCOPES.calendar])).rejects.toThrow(
      'did not grant every scope',
    );
    const err = (await go({ error: 'invalid_request', error_description: 'leaky CANARY_upstream_text' }, 400).catch((e) => e)) as Error;
    expect(err.message).toContain('answered 400 during sign-in (invalid_request)');
    expect(err.message).not.toContain('CANARY');
  });
});

describe('GoogleTokenSource', () => {
  const secrets: Record<string, string> = { client_id: 'client-abc.apps', client_secret: 'GOCSPX-secret-xyz', refresh_token: '1//refresh-token-abc' };
  function ctxWith(fetchImpl: typeof fetch, signal = new AbortController().signal) {
    return {
      fetch: createEgressFetch({ hosts: ['oauth2.googleapis.com', 'gmail.googleapis.com'], redactor: new Redactor(), fetchImpl, resolve: publicDns, sleep: async () => {} }),
      secret: async (n: string) => {
        if (!(n in secrets)) throw new Error(`no ${n}`);
        return secrets[n]!;
      },
      signal,
    };
  }

  it('caches by the monotonic clock, refreshes 60s early, and coalesces concurrent refreshes', async () => {
    const token = fakeToken();
    const { fetch, calls } = upstreamFetch({ token });
    let now = 1_000;
    const src = new GoogleTokenSource({ now: () => now });
    const ctx = ctxWith(fetch);
    const req = { connector: 'gmail', scopes: [GOOGLE_SCOPES.gmail] };
    const [a, b, c] = await Promise.all([src.accessToken(ctx, req), src.accessToken(ctx, req), src.accessToken(ctx, req)]);
    expect([a, b, c]).toEqual(['ya29.fake-access-token-1', 'ya29.fake-access-token-1', 'ya29.fake-access-token-1']);
    expect(src.refreshes).toBe(1);
    expect(Object.fromEntries(token.forms[0]!)).toEqual({ grant_type: 'refresh_token', client_id: 'client-abc.apps', client_secret: 'GOCSPX-secret-xyz', refresh_token: '1//refresh-token-abc' });
    expect(calls[0]!.method).toBe('POST');

    now += 3600_000 - REFRESH_EARLY_MS - 1;
    expect(await src.accessToken(ctx, req)).toBe('ya29.fake-access-token-1');
    now += 2;
    expect(await src.accessToken(ctx, req)).toBe('ya29.fake-access-token-2');
    // A different scope set, or connector, is a different token.
    token.scopeOf = () => GOOGLE_SCOPES.calendar;
    expect(await src.accessToken(ctx, { connector: 'calendar', scopes: [GOOGLE_SCOPES.calendar] })).toBe('ya29.fake-access-token-3');
    // Without the client secret when asked.
    await src.accessToken(ctx, { connector: 'x', scopes: [GOOGLE_SCOPES.calendar], useClientSecret: false });
    expect(token.forms.at(-1)!.has('client_secret')).toBe(false);
  });

  it('explains invalid_grant (Testing mode, 7 days) without quoting what Google said', async () => {
    const token = fakeToken();
    token.fail = { status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked. CANARY_desc_1//refresh-token-abc' } };
    const src = new GoogleTokenSource();
    const err = (await src.accessToken(ctxWith(upstreamFetch({ token }).fetch), { connector: 'gmail', scopes: ['s'] }).catch((e) => e)) as GoogleOAuthError;
    expect(err).toBeInstanceOf(GoogleOAuthError);
    expect(err.code).toBe('invalid_grant');
    expect(err.message).toContain('"Testing" mode');
    expect(err.message).toContain('7 days');
    expect(err.message).toContain('In production');
    expect(err.message).not.toMatch(/CANARY|refresh-token-abc|expired or revoked/);

    for (const [status, body, want] of [
      [401, { error: 'invalid_client' }, 'refused the OAuth client'],
      [500, 'Internal error with 1//refresh-token-abc', 'answered 500'],
      [400, 'not json', 'answered 400 during token refresh'],
      [200, '{"access_token": 5}', 'no usable access token'],
      [200, 'garbage', 'did not answer valid JSON'],
    ] as const) {
      const f = (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
      const e = (await new GoogleTokenSource().accessToken(ctxWith(f), { connector: 'g', scopes: ['s'] }).catch((x) => x)) as Error;
      expect(e.message).toContain(want);
      expect(e.message).not.toContain('refresh-token-abc');
    }
  });

  it('aborts a waiting caller on its own signal', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = (async () => {
      await gate;
      return new Response(JSON.stringify({ access_token: 'ya29.slow-token-value', expires_in: 3600, scope: 's' }), { status: 200 });
    }) as unknown as typeof fetch;
    const src = new GoogleTokenSource();
    const first = src.accessToken(ctxWith(slow), { connector: 'g', scopes: ['s'] });
    const ac = new AbortController();
    const second = src.accessToken(ctxWith(slow, ac.signal), { connector: 'g', scopes: ['s'] });
    ac.abort();
    await expect(second).rejects.toThrow('aborted');
    release();
    expect(await first).toBe('ya29.slow-token-value');
    expect(src.refreshes).toBe(1);
  });

  it('retries an API call once with a fresh token after a 401', async () => {
    const token = fakeToken();
    let n = 0;
    const { fetch } = upstreamFetch({
      token,
      override: (call) => (call.url.hostname === 'gmail.googleapis.com' ? new Response('{}', { status: n++ === 0 ? 401 : 200 }) : undefined),
    });
    const src = new GoogleTokenSource();
    const res = await googleFetch(ctxWith(fetch), src, { connector: 'gmail', scopes: [GOOGLE_SCOPES.gmail] }, 'https://gmail.googleapis.com/gmail/v1/users/me/profile');
    expect(res.status).toBe(200);
    expect(token.issued).toEqual(['ya29.fake-access-token-1', 'ya29.fake-access-token-2']);
  });
});

describe('Round 1 #8/#9: least privilege and a listener that never lingers', () => {
  const secrets: Record<string, string> = { client_id: 'client-abc.apps', client_secret: 'GOCSPX-secret-xyz', refresh_token: '1//refresh-token-abc' };
  const ctxWith = (fetchImpl: typeof fetch) => ({
    fetch: createEgressFetch({ hosts: ['oauth2.googleapis.com'], redactor: new Redactor(), fetchImpl, resolve: publicDns, sleep: async () => {} }),
    secret: async (n: string) => secrets[n]!,
    signal: new AbortController().signal,
  });
  const answering = (body: Record<string, unknown>) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

  it('checks the granted scope on every refresh, failing closed on a narrower, missing or broader grant', async () => {
    const req = { connector: 'gmail', scopes: [GOOGLE_SCOPES.gmail] };
    const ok = { access_token: 'ya29.scoped-token-1', expires_in: 3600 };
    expect(await new GoogleTokenSource().accessToken(ctxWith(answering({ ...ok, scope: GOOGLE_SCOPES.gmail })), req)).toBe('ya29.scoped-token-1');
    for (const [scope, want] of [
      [undefined, 'did not say which scopes'],
      ['', 'did not grant every scope'],
      [GOOGLE_SCOPES.calendar, 'did not grant every scope'],
      [`${GOOGLE_SCOPES.gmail} ${GOOGLE_SCOPES.calendar}`, 'granted more than this connector needs'],
      [`${GOOGLE_SCOPES.gmail} https://mail.google.com/`, 'granted more than this connector needs'],
    ] as const) {
      const e = (await new GoogleTokenSource().accessToken(ctxWith(answering({ ...ok, scope })), req).catch((x) => x)) as Error;
      expect(e, String(scope)).toBeInstanceOf(GoogleOAuthError);
      expect(e.message).toContain(want);
      expect(e.message).not.toContain('scoped-token');
    }
    expect(() => checkGrantedScopes(`${GOOGLE_SCOPES.calendar}`, [GOOGLE_SCOPES.calendar], 'x')).not.toThrow();
  });

  it('refuses a sign-in that grants more than asked for', async () => {
    let port = 0;
    const fetchImpl = (async () => new Response(JSON.stringify({ refresh_token: '1//broad-refresh', scope: `${GOOGLE_SCOPES.gmail} ${GOOGLE_SCOPES.calendar}` }), { status: 200 })) as unknown as typeof fetch;
    const flow = startGooglePkceFlow({
      clientId: 'client-123.apps.googleusercontent.com',
      scopes: [GOOGLE_SCOPES.gmail],
      fetchImpl,
      resolve: publicDns,
      onListening: (p) => (port = p),
      openUrl: (url) => void rawGet(port, `/callback?state=${new URL(url).searchParams.get('state')}&code=4/ok`),
    });
    await expect(flow).rejects.toThrow('granted more than this connector needs');
  });

  it('a hanging browser opener never keeps the listener open past the timeout or an abort', async () => {
    let port = 0;
    const started = Date.now();
    await expect(
      startGooglePkceFlow({ clientId: 'client-123.apps.googleusercontent.com', scopes: [GOOGLE_SCOPES.gmail], timeoutMs: 50, resolve: publicDns, onListening: (p) => (port = p), openUrl: () => new Promise(() => {}) }),
    ).rejects.toThrow('Timed out');
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(rawGet(port, '/callback')).rejects.toThrow();
    const ac = new AbortController();
    const flow = startGooglePkceFlow({
      clientId: 'client-123.apps.googleusercontent.com',
      scopes: [GOOGLE_SCOPES.gmail],
      resolve: publicDns,
      signal: ac.signal,
      onListening: (p) => (port = p),
      openUrl: () => new Promise(() => {}),
    });
    setTimeout(() => ac.abort(), 20);
    await expect(flow).rejects.toThrow('cancelled');
    await expect(rawGet(port, '/callback')).rejects.toThrow();
    // An opener that throws ends the flow without quoting what it threw.
    await expect(
      startGooglePkceFlow({
        clientId: 'client-123.apps.googleusercontent.com',
        scopes: [GOOGLE_SCOPES.gmail],
        resolve: publicDns,
        openUrl: () => {
          throw new Error('CANARY_opener_detail');
        },
      }),
    ).rejects.toThrow(/^Could not show the Google sign-in URL$/);
  });

  it('closes the listener once the callback is answered, before the code exchange', async () => {
    let port = 0;
    let listenerUpDuringExchange: boolean | undefined;
    const fetchImpl = (async () => {
      listenerUpDuringExchange = await rawGet(port, '/callback').then(
        () => true,
        () => false,
      );
      return new Response(JSON.stringify({ refresh_token: '1//closed-first', scope: GOOGLE_SCOPES.gmail }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await startGooglePkceFlow({
      clientId: 'client-123.apps.googleusercontent.com',
      scopes: [GOOGLE_SCOPES.gmail],
      fetchImpl,
      resolve: publicDns,
      onListening: (p) => (port = p),
      openUrl: (url) => void rawGet(port, `/callback?state=${new URL(url).searchParams.get('state')}&code=4/ok`),
    });
    expect(r.refreshToken).toBe('1//closed-first');
    expect(listenerUpDuringExchange).toBe(false);
  });
});

describe('Round 2 #10 and #8', () => {
  it("settles on 'finish', and treats a socket closed before it as dropped, never as delivered", () => {
    const fake = () => Object.assign(new EventEmitter(), { writableFinished: false });
    const seen: string[] = [];
    const flushed = fake();
    onFlushed(flushed as never, () => seen.push('flushed'), () => seen.push('dropped'));
    flushed.writableFinished = true;
    flushed.emit('finish');
    flushed.emit('close');
    const dropped = fake();
    onFlushed(dropped as never, () => seen.push('flushed'), () => seen.push('dropped'));
    dropped.emit('close');
    dropped.emit('finish');
    // A 'close' that comes once the response finished is not a drop either.
    const late = fake();
    onFlushed(late as never, () => seen.push('flushed'), () => seen.push('dropped'));
    late.writableFinished = true;
    late.emit('close');
    expect(seen).toEqual(['flushed', 'dropped']);
  });

  it('reads the OAuth credential from one vault snapshot when the context offers it', async () => {
    const asked: string[][] = [];
    let forms: URLSearchParams | undefined;
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      forms = new URLSearchParams(String(init?.body));
      return new Response(JSON.stringify({ access_token: 'ya29.snapshot-token', expires_in: 3600, scope: GOOGLE_SCOPES.gmail }), { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = {
      fetch: createEgressFetch({ hosts: ['oauth2.googleapis.com'], redactor: new Redactor(), fetchImpl, resolve: publicDns, sleep: async () => {} }),
      secret: async (): Promise<string> => {
        throw new Error('one at a time must not be used');
      },
      secrets: async (names: readonly string[]) => {
        asked.push([...names]);
        return { client_id: 'client-snap.apps', client_secret: 'GOCSPX-snap-secret', refresh_token: '1//snap-refresh' };
      },
      signal: new AbortController().signal,
    };
    expect(await new GoogleTokenSource().accessToken(ctx, { connector: 'gmail', scopes: [GOOGLE_SCOPES.gmail] })).toBe('ya29.snapshot-token');
    expect(asked).toEqual([['client_id', 'client_secret', 'refresh_token']]);
    expect(Object.fromEntries(forms!)).toMatchObject({ client_id: 'client-snap.apps', client_secret: 'GOCSPX-snap-secret', refresh_token: '1//snap-refresh' });
    const missing = { ...ctx, secrets: async () => ({ client_id: 'client-snap.apps' }) };
    await expect(new GoogleTokenSource().accessToken(missing, { connector: 'gmail', scopes: [GOOGLE_SCOPES.gmail] })).rejects.toThrow('client_secret is not set');
  });
});
