import { afterEach, expect, test, vi } from 'vitest';
import { setup, signIn } from '../tests/setup';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import * as oauth from './mcpOAuth';
import { agentGrantLive } from './mcpOAuth';
import { sha256 } from './keys';
import { ALL_EDIT } from './lib/access';

type TestHarness = Pick<ReturnType<typeof setup>, 'run'>;
type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: 'read' | 'write' };
const RESOURCE = 'https://atlas.test/api/mcp';
const REDIRECT = 'http://127.0.0.1:45678/callback';
const VERIFIER = 'a'.repeat(43);
async function invoke<T = any>(harness: TestHarness, fn: unknown, args: Record<string, unknown>): Promise<T> {
  // Execute the real registered function inside the disposable Postgres transaction.
  return harness.run((ctx) =>
    (fn as { _handler: (ctx: unknown, args: Record<string, unknown>) => Promise<T> })._handler(ctx, args),
  );
}
async function fixture(scope: 'read' | 'write' = 'read') {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const t = setup();
  const owner = await signIn(t, 'OAuthOwner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Private knowledge' });
  const registered = await invoke<{ client_id: string }>(t, oauth.register, {
    args: { client_name: 'Local test client', redirect_uris: [REDIRECT] },
  });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(VERIFIER)));
  const challenge = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const request = {
    clientId: registered.client_id,
    redirectUri: REDIRECT,
    resource: RESOURCE,
    challenge,
    responseType: 'code',
    challengeMethod: 'S256',
    requestedScope: scope,
  };
  const authorized = await invoke<{ code: string; redirectUri: string }>(owner, oauth.consent, {
    ...request,
    workspaceId,
    scope,
  });
  const exchange = (overrides: Record<string, unknown> = {}) =>
    invoke<Tokens | { error: string }>(t, oauth.exchange, {
      args: {
        grant_type: 'authorization_code',
        client_id: registered.client_id,
        code: authorized.code,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        code_verifier: VERIFIER,
        ...overrides,
      },
    });
  const auth = async (access: string, resource = RESOURCE) =>
    invoke(t, oauth.authenticate, { tokenHash: await sha256(access), resource });
  return { t, owner, workspaceId, registered, request, authorized, exchange, auth };
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});
/** Freezes the clock. The limiter refills by elapsed time, and these tests count exact attempts. */
const frozenClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
};

test('authorization binds canonical resource, PKCE S256, registered callback and requested write scope', async () => {
  const f = await fixture();
  expect(await invoke(f.owner, oauth.inspect, f.request)).toMatchObject({
    name: 'Local test client',
    resource: RESOURCE,
    canWrite: false,
  });
  for (const change of [
    { resource: 'https://other.test/api/mcp', origin: 'https://other.test' },
    { redirectUri: 'http://127.0.0.1:45679/callback' },
    { challengeMethod: 'plain' },
    { challenge: 'too-short' },
  ]) {
    expect(await invoke(f.owner, oauth.inspect, { ...f.request, ...change })).toBeNull();
    await expect(
      invoke(f.owner, oauth.consent, { ...f.request, ...change, workspaceId: f.workspaceId, scope: 'read' }),
    ).rejects.toThrow();
  }
  await expect(
    invoke(f.owner, oauth.consent, { ...f.request, workspaceId: f.workspaceId, scope: 'write' }),
  ).rejects.toThrow();
  await expect(invoke(f.t, oauth.consent, { ...f.request, workspaceId: f.workspaceId, scope: 'read' })).rejects.toThrow(
    /Sign in/,
  );
});

test('wrong verifier, client, callback or audience cannot consume an authorization code', async () => {
  const f = await fixture();
  for (const change of [
    { code_verifier: 'b'.repeat(43) },
    { client_id: 'other-client' },
    { redirect_uri: `${REDIRECT}?other=1` },
    { resource: 'https://other.test/api/mcp', resourceOrigin: 'https://other.test' },
  ])
    expect(await f.exchange(change)).toMatchObject({ error: 'invalid_grant' });
  const tokens = (await f.exchange()) as Tokens;
  expect(tokens).toMatchObject({ expires_in: 900, scope: 'read' });
  const principal = await f.auth(tokens.access_token);
  expect(principal).toMatchObject({ scope: 'read', workspaceId: f.workspaceId });
  expect(await f.auth(tokens.access_token, 'https://other.test/api/mcp')).toBeNull();
  expect(await f.auth(tokens.refresh_token)).toBeNull();
  const rows = await f.t.run(async (ctx) => ({
    codes: await ctx.db.query('mcpCodes').take(10),
    tokens: await ctx.db.query('mcpTokens').take(10),
  }));
  expect(JSON.stringify(rows)).not.toContain(f.authorized.code);
  expect(JSON.stringify(rows)).not.toContain(tokens.access_token);
  expect(JSON.stringify(rows)).not.toContain(tokens.refresh_token);
});

test('authorization code expires and successful code reuse revokes its authorization', async () => {
  const f = await fixture();
  const tokens = (await f.exchange()) as Tokens;
  expect(await f.auth(tokens.access_token)).not.toBeNull();
  expect(await f.exchange({ scope: 'write' })).toMatchObject({ error: 'invalid_grant' });
  expect(await f.auth(tokens.access_token)).toBeNull();
  const expired = await fixture();
  await expired.t.run(async (ctx) => {
    const row = await ctx.db.query('mcpCodes').first();
    await ctx.db.patch('mcpCodes', row!._id, { expiresAt: Date.now() - 1 });
  });
  expect(await expired.exchange()).toMatchObject({ error: 'invalid_grant' });
});

test('refresh rotation binds client and audience, rejects scope escalation, and replay revokes newer tokens', async () => {
  const f = await fixture();
  const first = (await f.exchange()) as Tokens;
  const refresh = (token: string, overrides: Record<string, unknown> = {}) =>
    invoke<Tokens | { error: string }>(f.t, oauth.exchange, {
      args: {
        grant_type: 'refresh_token',
        client_id: f.registered.client_id,
        refresh_token: token,
        resource: RESOURCE,
        ...overrides,
      },
    });
  expect(await refresh(first.refresh_token, { client_id: 'other-client' })).toMatchObject({ error: 'invalid_grant' });
  expect(await refresh(first.refresh_token, { resource: 'https://other.test/api/mcp' })).toMatchObject({
    error: 'invalid_grant',
  });
  expect(await refresh(first.refresh_token, { scope: 'write' })).toMatchObject({ error: 'invalid_scope' });
  const second = (await refresh(first.refresh_token)) as Tokens;
  expect(second.access_token).not.toBe(first.access_token);
  expect(second.refresh_token).not.toBe(first.refresh_token);
  expect(await f.auth(second.access_token)).not.toBeNull();
  expect(await refresh(first.refresh_token, { scope: 'write' })).toMatchObject({ error: 'invalid_grant' });
  expect(await f.auth(second.access_token)).toBeNull();
  expect(await refresh(second.refresh_token)).toMatchObject({ error: 'invalid_grant' });
});

test('every request resolves the current human, and revoke is restricted to its consenting user', async () => {
  const f = await fixture('write');
  const tokens = (await f.exchange()) as Tokens;
  const principal = (await f.auth(tokens.access_token)) as { grantId: Id<'mcpGrants'>; memberId: Id<'members'> };
  const other = await signIn(f.t, 'OAuthOther');
  await expect(invoke(other, oauth.revoke, { grantId: principal.grantId })).rejects.toThrow(/Not your connection/);
  await f.t.run((ctx) => ctx.db.patch('members', principal.memberId, { removed: true }));
  expect(await f.auth(tokens.access_token)).toBeNull();
  await f.t.run((ctx) => ctx.db.patch('members', principal.memberId, { removed: false }));
  expect(await f.auth(tokens.access_token)).not.toBeNull();
  await invoke(f.owner, oauth.revoke, { grantId: principal.grantId });
  expect(await f.auth(tokens.access_token)).toBeNull();
  const rows = await invoke<{ page: { id: string; revoked: boolean; workspaceId: string }[] }>(f.owner, oauth.list, {
    paginationOpts: { numItems: 20, cursor: null },
  });
  expect(rows.page).toEqual([
    expect.objectContaining({ id: principal.grantId, revoked: true, workspaceId: f.workspaceId }),
  ]);
  expect(
    (await invoke<{ page: unknown[] }>(other, oauth.list, { paginationOpts: { numItems: 20, cursor: null } })).page,
  ).toEqual([]);
});

test('client registration rejects insecure redirects and unsupported public-client settings', async () => {
  vi.stubEnv('ATLAS_PUBLIC_URL', 'https://atlas.test');
  const t = setup();
  for (const redirect of [
    'javascript:alert(1)',
    'http://remote.test/callback',
    'http://localhost.remote.test/cb',
    'https://client.test/cb#fragment',
  ])
    expect(await invoke(t, oauth.register, { args: { redirect_uris: [redirect] } })).toMatchObject({
      error: 'invalid_client_metadata',
    });
  // A client that asks for a secret is registered as the public PKCE client Atlas issues.
  expect(
    await invoke(t, oauth.register, {
      args: { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_post' },
    }),
  ).toMatchObject({ client_id: expect.stringMatching(/^atlas_client_/), token_endpoint_auth_method: 'none' });
  expect(
    await invoke(t, oauth.register, { args: { redirect_uris: [REDIRECT], grant_types: ['implicit'] } }),
  ).toMatchObject({ error: 'invalid_client_metadata' });
});

test('public connection pagination reaches older grants and accepts pinned page boundaries', async () => {
  const f = await fixture();
  const firstGrant = await f.t.run(async (ctx) => {
    const original = await ctx.db.query('mcpGrants').first();
    for (let index = 0; index < 105; index++)
      await ctx.db.insert('mcpGrants', {
        clientId: original!.clientId,
        userId: original!.userId,
        memberId: original!.memberId,
        workspaceId: original!.workspaceId,
        scope: 'read',
        resource: RESOURCE,
        createdAt: Date.now(),
      });
    return original!._id;
  });
  let cursor: string | null = null;
  const seen = new Set<string>();
  let firstBoundary = '';
  for (let pageNumber = 0; pageNumber < 10; pageNumber++) {
    const result: { page: { id: string }[]; isDone: boolean; continueCursor: string } = await f.owner.query(
      api.mcpOAuth.list,
      { paginationOpts: { numItems: 20, cursor } },
    );
    if (!pageNumber) firstBoundary = result.continueCursor;
    for (const grant of result.page) {
      expect(seen.has(grant.id)).toBe(false);
      seen.add(grant.id);
    }
    if (result.isDone) break;
    cursor = result.continueCursor;
  }
  expect(seen.size).toBe(106);
  expect(seen.has(firstGrant)).toBe(true);
  const pinned = await f.owner.query(api.mcpOAuth.list, {
    paginationOpts: { numItems: 20, cursor: null, endCursor: firstBoundary },
  });
  expect(pinned.page).toHaveLength(20);
  await f.owner.mutation(api.mcpOAuth.revoke, { grantId: firstGrant });
});

test('connector defaults are accepted: extra scopes, an omitted resource and a trailing slash', async () => {
  const f = await fixture();
  const chatgptLike = { ...f.request, resource: '', requestedScope: 'read write offline_access' };
  expect(await invoke(f.owner, oauth.inspect, chatgptLike)).toMatchObject({ resource: RESOURCE, canWrite: true });
  const granted = await invoke<{ code: string }>(f.owner, oauth.consent, {
    ...chatgptLike,
    workspaceId: f.workspaceId,
    scope: 'write',
  });
  const tokens = (await invoke<Tokens>(f.t, oauth.exchange, {
    args: {
      grant_type: 'authorization_code',
      client_id: f.registered.client_id,
      code: granted.code,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      scope: 'read write offline_access',
    },
  })) as Tokens;
  expect(tokens).toMatchObject({ scope: 'write', refresh_token: expect.any(String) });
  const refreshed = await invoke<Tokens>(f.t, oauth.exchange, {
    args: {
      grant_type: 'refresh_token',
      client_id: f.registered.client_id,
      refresh_token: tokens.refresh_token,
      resource: `${RESOURCE}/`,
    },
  });
  expect(refreshed).toMatchObject({ scope: 'write' });
  expect(await invoke(f.owner, oauth.inspect, { ...f.request, resource: 'https://other.test/api/mcp' })).toBeNull();
  expect(await invoke(f.owner, oauth.inspect, { ...f.request, requestedScope: 'openid profile' })).toMatchObject({
    canWrite: false,
  });
});

test('an agent connection that is revoked stops its calls, including ones already on their way (AG-5)', async () => {
  const f = await fixture('write');
  const approved = await invoke<{ code: string }>(f.owner, oauth.consent, {
    ...f.request,
    workspaceId: f.workspaceId,
    scope: 'write',
    as: 'agent',
    agentName: 'Scout',
  });
  const tokens = await invoke<Tokens>(f.t, oauth.exchange, {
    args: {
      grant_type: 'authorization_code',
      client_id: f.registered.client_id,
      code: approved.code,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      code_verifier: VERIFIER,
    },
  });
  const principal = (await f.auth(tokens.access_token)) as { grantId: Id<'mcpGrants'>; agent: { tokenHash: string } };
  expect(principal.agent).toBeTruthy();
  // What the HTTP layer hands the agent dispatcher: the agent key, plus the connection it came through.
  const grantTokenHash = await sha256(tokens.access_token);
  const dispatch = (action: string, args: Record<string, unknown> = {}) =>
    f.t.action(internal.agentDispatch.dispatch, { tokenHash: principal.agent.tokenHash, agent: 'Scout', action, args, grantTokenHash });
  expect(await dispatch('checkin', { doing: 'before' })).toMatchObject({ result: expect.anything() });
  expect(await f.t.run((ctx) => agentGrantLive(ctx, grantTokenHash, principal.agent.tokenHash))).toBe(true);

  await invoke(f.owner, oauth.revoke, { grantId: principal.grantId });
  // The key still exists and is not revoked, but the connection that approved it is gone.
  expect(await f.t.run((ctx) => agentGrantLive(ctx, grantTokenHash, principal.agent.tokenHash))).toBe(false);
  expect(await dispatch('checkin', { doing: 'after' })).toMatchObject({ error: { code: 'forbidden' } });
});

test('approving an agent again with more access replaces its connection grant (AG-14)', async () => {
  const f = await fixture('write');
  const view = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'view' } as const;
  const approve = (agentPerms: typeof view | typeof ALL_EDIT) =>
    invoke<{ code: string }>(f.owner, oauth.consent, { ...f.request, workspaceId: f.workspaceId, scope: 'write', as: 'agent', agentName: 'Scout', agentPerms });
  const connect = async (code: string) => {
    const tokens = await invoke<Tokens>(f.t, oauth.exchange, {
      args: { grant_type: 'authorization_code', client_id: f.registered.client_id, code, redirect_uri: REDIRECT, resource: RESOURCE, code_verifier: VERIFIER },
    });
    return (await f.auth(tokens.access_token)) as { agent: { tokenHash: string } };
  };
  const first = await connect((await approve(view)).code);
  await f.t.action(internal.agentDispatch.dispatch, { tokenHash: first.agent.tokenHash, agent: 'Scout', action: 'checkin', args: {} });
  const grantOf = async () => {
    const member = await f.t.run((ctx) => ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', f.workspaceId).eq('name', 'Scout')).unique());
    return f.t.run((ctx) => ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', member!._id).eq('projectId', undefined)).unique());
  };
  expect((await grantOf())?.perms).toEqual(view);
  await connect((await approve(ALL_EDIT)).code);
  expect((await grantOf())?.perms).toEqual(ALL_EDIT);
});

// SEC-12: unauthenticated attempts are charged to the caller's address, so one address cannot use up
// the allowance of another. A global ceiling still applies to all of them together.
const stray = () => ({
  grant_type: 'refresh_token',
  client_id: 'not-a-client',
  refresh_token: `atlas_refresh_${'a'.repeat(43)}`,
  resource: RESOURCE,
});

test('a flood of bad exchanges from one address does not block another address', async () => {
  frozenClock();
  const f = await fixture();
  const attacker = f.t.withClient('198.51.100.9');
  const honest = f.t.withClient('203.0.113.20');
  for (let i = 0; i < 120; i++) expect(await invoke(attacker, oauth.exchange, { args: stray() })).toMatchObject({ error: 'invalid_grant' });
  expect(await invoke(attacker, oauth.exchange, { args: stray() })).toMatchObject({ error: 'temporarily_unavailable' });
  // The same bad request from another address is still judged on its merits, and the real code works.
  expect(await invoke(honest, oauth.exchange, { args: stray() })).toMatchObject({ error: 'invalid_grant' });
  const tokens = await invoke<Tokens>(honest, oauth.exchange, {
    args: {
      grant_type: 'authorization_code',
      client_id: f.registered.client_id,
      code: f.authorized.code,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      code_verifier: VERIFIER,
    },
  });
  expect(tokens).toMatchObject({ scope: 'read' });
});

test('a flood of registrations from one address does not block another address', async () => {
  frozenClock();
  const f = await fixture();
  const body = { client_name: 'Flood', redirect_uris: [REDIRECT] };
  for (let i = 0; i < 30; i++)
    expect(await invoke(f.t.withClient('198.51.100.9'), oauth.register, { args: body })).toHaveProperty('client_id');
  expect(await invoke(f.t.withClient('198.51.100.9'), oauth.register, { args: body })).toMatchObject({
    error: 'temporarily_unavailable',
  });
  expect(await invoke(f.t.withClient('203.0.113.20'), oauth.register, { args: body })).toHaveProperty('client_id');
});

test('the global ceiling applies across addresses, and counts every caller', async () => {
  frozenClock();
  const f = await fixture(); // its registration (no address) is one of the 300 in the global bucket
  const body = { client_name: 'Spread', redirect_uris: [REDIRECT] };
  for (let i = 0; i < 299; i++)
    expect(await invoke(f.t.withClient(`10.0.${Math.floor(i / 250)}.${i % 250}`), oauth.register, { args: body })).toHaveProperty(
      'client_id',
    );
  expect(await invoke(f.t.withClient('10.9.9.9'), oauth.register, { args: body })).toMatchObject({
    error: 'temporarily_unavailable',
  });
}, 60_000);

test('a validated exchange is also limited per grant, so changing address does not dodge it', async () => {
  frozenClock();
  const f = await fixture();
  let refresh = ((await f.exchange()) as Tokens).refresh_token; // the code exchange is charged to the grant too
  for (let used = 2; used <= 120; used++) {
    const next = await invoke<Tokens>(f.t.withClient(`192.0.2.${used % 250}`), oauth.exchange, {
      args: { grant_type: 'refresh_token', client_id: f.registered.client_id, refresh_token: refresh, resource: RESOURCE },
    });
    expect(next).toHaveProperty('refresh_token');
    refresh = (next as Tokens).refresh_token;
  }
  expect(
    await invoke(f.t.withClient('192.0.2.200'), oauth.exchange, {
      args: { grant_type: 'refresh_token', client_id: f.registered.client_id, refresh_token: refresh, resource: RESOURCE },
    }),
  ).toMatchObject({ error: 'temporarily_unavailable' });
}, 60_000);
