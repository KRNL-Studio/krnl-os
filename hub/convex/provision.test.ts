// KOB-8 step 4. The module that makes the assertion and calls what changed? (lib/provision.ts), without the
// database: the settings it needs, the assertion's claims, the shape of the call, and what a person is told.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConvexError } from 'convex/values';
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  CHANGES,
  OS,
  S1,
  S2,
  enableEnv,
  routedFetch,
  whatChanged,
  workosStub,
} from '../tests/helpers/provisioning';
import {
  PROVISION_MESSAGES,
  ProvisionError,
  describe as describeFailure,
  makeAssertion,
  parseEnabled,
  parseRevoked,
  parseWorkspaces,
  provisionCall,
  provisioning,
  verifiedPerson,
  type Provisioning,
  type VerifiedPerson,
} from './lib/provision';

const key = (secret: string) => new TextEncoder().encode(secret);
const asha: VerifiedPerson = { sub: 'user_01ASHA', email: 'asha@example.com', name: 'Asha Rao', emailVerified: true };
const p: Provisioning = { origin: CHANGES, issuer: OS, secret: S1 };

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** The error a promise rejects with, which must be a ConvexError a browser can show. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => {
      throw new Error('Expected a refusal');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return (error as ConvexError<{ code: string; message: string }>).data;
}

/* ---- the settings ---- */

test('Enable releases is on only when every setting it needs is usable', () => {
  enableEnv();
  expect(provisioning()).toEqual({ origin: CHANGES, issuer: OS, secret: S1 });
  // A rotation lists both; the first signs.
  enableEnv({ WHAT_CHANGED_SECRET: `${S2}, ${S1}` });
  expect(provisioning()?.secret).toBe(S2);
  // A trailing slash on the public address is the same address, as the sign-in token has it.
  enableEnv({ ATLAS_PUBLIC_URL: `${OS}/` });
  expect(provisioning()?.issuer).toBe(OS);
  // KRNL OS on this machine, for development.
  enableEnv({ ATLAS_PUBLIC_URL: 'http://127.0.0.1:5173' });
  expect(provisioning()?.issuer).toBe('http://127.0.0.1:5173');
});

test.each([
  ['no what changed? address', { WHAT_CHANGED_ORIGIN: undefined }],
  ['no secret', { WHAT_CHANGED_SECRET: undefined }],
  ['a secret of 31 bytes', { WHAT_CHANGED_SECRET: 'a'.repeat(31) }],
  ['a short second secret', { WHAT_CHANGED_SECRET: `${S1},${'b'.repeat(10)}` }],
  ['an address with a path', { WHAT_CHANGED_ORIGIN: `${CHANGES}/app` }],
  ['an address with a slash on the end', { WHAT_CHANGED_ORIGIN: `${CHANGES}/` }],
  ['an http address', { WHAT_CHANGED_ORIGIN: 'http://changes.krnl.studio' }],
  ['an address nobody approved', { WHAT_CHANGED_ORIGIN: 'https://changes.elsewhere.example' }],
  ['no public address for KRNL OS', { ATLAS_PUBLIC_URL: undefined }],
  ['a public address with a path', { ATLAS_PUBLIC_URL: `${OS}/app` }],
  ['an http public address that is not this machine', { ATLAS_PUBLIC_URL: 'http://os.krnl.studio' }],
  ['no WorkOS key', { WORKOS_API_KEY: undefined }],
  ['no WorkOS client', { WORKOS_CLIENT_ID: undefined }],
])('Enable releases is off with %s', (_name, over) => {
  vi.stubEnv('WHAT_CHANGED_ORIGINS', '');
  enableEnv(over);
  expect(provisioning()).toBeNull();
});

test('an address listed in WHAT_CHANGED_ORIGINS can be enabled against, and the warnings never print a secret', async () => {
  vi.stubEnv('WHAT_CHANGED_ORIGINS', 'https://changes.example.com');
  enableEnv({ WHAT_CHANGED_ORIGIN: 'https://changes.example.com' });
  expect(provisioning()?.origin).toBe('https://changes.example.com');
  const short = 'short-secret-value-123';
  enableEnv({ WHAT_CHANGED_SECRET: short });
  // A fresh copy of the module, because each warning is given once per process.
  vi.resetModules();
  const fresh = await import('./lib/provision');
  expect(fresh.provisioning()).toBeNull();
  const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
  expect(logged).toContain('WHAT_CHANGED_SECRET');
  expect(logged).not.toContain(short);
});

/* ---- the assertion ---- */

test('the assertion carries the claims what changed? requires, for one person, and a minute to live', async () => {
  const now = Date.UTC(2026, 9, 24, 12, 0, 0);
  const jwt = await makeAssertion(p, asha, now);
  expect(decodeProtectedHeader(jwt)).toEqual({ alg: 'HS256', typ: 'krnl-provision+jwt' });
  const claims = decodeJwt(jwt);
  expect(claims).toEqual({
    iss: OS,
    aud: `${CHANGES}/api/integration/krnl/provision`,
    sub: 'user_01ASHA',
    email: 'asha@example.com',
    email_verified: true,
    name: 'Asha Rao',
    iat: now / 1000,
    exp: now / 1000 + 60,
    jti: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  // Signed with the secret it was given, and with no other.
  await jwtVerify(jwt, key(S1), { algorithms: ['HS256'], currentDate: new Date(now) });
  await expect(jwtVerify(jwt, key(S2), { currentDate: new Date(now) })).rejects.toThrow();
  // A fresh identifier each time, so two assertions are never the same string.
  expect(decodeJwt(await makeAssertion(p, asha, now)).jti).not.toBe(claims.jti);
});

test('a person with no name is named by nothing, and an assertion cannot be made for an unverified email', async () => {
  const claims = decodeJwt(await makeAssertion(p, { sub: 'user_1', email: 'a@example.com', emailVerified: true }));
  expect(Object.keys(claims)).not.toContain('name');
  // The type refuses it; at run time the claim is always true because there is no other value to give.
  // @ts-expect-error emailVerified can only be true
  const refused: VerifiedPerson = { sub: 'user_1', email: 'a@example.com', emailVerified: false };
  expect(refused).toBeDefined();
});

/* ---- the person, as WorkOS says ---- */

test('the person is read from WorkOS: the email and whether it is verified are WorkOS\'s', async () => {
  enableEnv();
  const workos = workosStub();
  workos.person('user_01ASHA', { email: 'asha@work.example', first_name: 'Asha', last_name: 'Rao' });
  vi.stubGlobal('fetch', routedFetch({ workos }));
  expect(await verifiedPerson('user_01ASHA')).toEqual({ sub: 'user_01ASHA', email: 'asha@work.example', name: 'Asha Rao', emailVerified: true });
  expect(workos.calls).toEqual(['GET /user_management/users/user_01ASHA']);
});

test.each([
  ['false', false],
  ['missing', undefined],
  ['the word true', 'true'],
  ['the number 1', 1],
  ['null', null],
])('an email WorkOS reports as %s is not verified, and says so', async (_name, value) => {
  enableEnv();
  const workos = workosStub();
  workos.person('user_01ASHA', { email: 'asha@example.com', email_verified: value });
  const fetch = routedFetch({ workos });
  vi.stubGlobal('fetch', fetch);
  const said = await refusal(verifiedPerson('user_01ASHA'));
  expect(said.code).toBe('email_unverified');
  expect(said.message).toContain('has not been verified');
});

test('WorkOS not knowing the person, failing, or answering for someone else all refuse', async () => {
  enableEnv();
  const workos = workosStub();
  workos.person('user_01ASHA', { email: 'asha@example.com' });
  workos.person('user_01OTHER', { email: 'other@example.com', id: 'user_01SOMEONE' });
  vi.stubGlobal('fetch', routedFetch({ workos }));
  expect((await refusal(verifiedPerson('user_NOBODY'))).code).toBe('unauthenticated');
  expect((await refusal(verifiedPerson('user_01OTHER'))).code).toBe('account_unavailable');
  workos.fail = 500;
  const down = await refusal(verifiedPerson('user_01ASHA'));
  expect(down.code).toBe('account_unavailable');
  expect(down.message).not.toContain('asha@example.com');
  workos.fail = 'drop';
  expect((await refusal(verifiedPerson('user_01ASHA'))).code).toBe('account_unavailable');
});

test('an id that is not a WorkOS id is refused before WorkOS is asked anything', async () => {
  enableEnv();
  const workos = workosStub();
  vi.stubGlobal('fetch', routedFetch({ workos }));
  for (const sub of ['', '../users', 'user/1', 'user 1', 'a'.repeat(101), 'user?x=1', 'user%2F1'])
    expect((await refusal(verifiedPerson(sub))).code).toBe('unauthenticated');
  expect(workos.calls).toEqual([]);
});

/* ---- the call ---- */

test('the call goes to the one provision address, as the person, with no redirects, a timeout and no cache', async () => {
  const standin = whatChanged();
  const workos = workosStub();
  const fetch = routedFetch({ workos, whatChanged: standin });
  vi.stubGlobal('fetch', fetch);
  const data = await provisionCall(p, asha, 'products.list', {});
  expect(data).toMatchObject({ workspaces: [{ products: [] }] });
  const [seen] = fetch.seen;
  expect(seen.method).toBe('POST');
  expect(seen.url).toBe(`${CHANGES}/api/integration/krnl/provision`);
  expect(seen.init).toMatchObject({ redirect: 'error', cache: 'no-store' });
  expect(seen.init?.signal).toBeInstanceOf(AbortSignal);
  expect(seen.init?.signal?.aborted).toBe(false);
  const headers = new Headers(seen.init?.headers);
  expect(headers.get('authorization')).toMatch(/^KRNL [\w-]+\.[\w-]+\.[\w-]+$/);
  expect(headers.get('content-type')).toBe('application/json');
  const sent = seen.init?.body;
  expect(typeof sent).toBe('string');
  expect(JSON.parse(sent as string)).toEqual({ command: 'products.list', args: {} });
  // what changed? accepted it: that is its own list of checks, run by hand in the stand-in.
  expect(standin.calls[0].identity).toMatchObject({ sub: 'user_01ASHA', email: 'asha@example.com' });
});

test('a redirect is never followed, so the assertion goes only where it was addressed', async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/api/integration/krnl/provision') res.writeHead(302, { location: '/elsewhere' }).end();
    else res.writeHead(200).end('{"ok":true,"data":{}}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const local = { ...p, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    const failure = await provisionCall(local, asha, 'products.list', {}).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ProvisionError);
    expect(hits).toEqual(['/api/integration/krnl/provision']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a service that does not answer in time is a timeout, not a hang', async () => {
  const real = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => real(150));
  const server = createServer(() => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const local = { ...p, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    const failure = (await provisionCall(local, asha, 'token.revoke', { workspaceId: 'w', token: 't' }).catch((e: unknown) => e)) as ProvisionError;
    expect(failure).toBeInstanceOf(ProvisionError);
    expect(failure.kind).toBe('timeout');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test.each([
  ['a dead connection', () => { throw new TypeError('fetch failed'); }, 'down'],
  ['a timeout', () => { throw new DOMException('The operation timed out', 'TimeoutError'); }, 'timeout'],
])('%s is told apart', async (_name, before, kind) => {
  vi.stubGlobal('fetch', routedFetch({ workos: workosStub(), whatChanged: whatChanged(), before }));
  const failure = (await provisionCall(p, asha, 'products.list', {}).catch((e: unknown) => e)) as ProvisionError;
  expect(failure.kind).toBe(kind);
});

test.each([
  ['a page of HTML', () => new Response('<html>Bad gateway</html>', { status: 502 })],
  ['an empty answer', () => new Response('', { status: 200 })],
  ['JSON that is not an envelope', () => Response.json([1, 2, 3])],
  ['an envelope with no ok', () => Response.json({ data: {} })],
  ['more than a megabyte', () => new Response(`{"ok":true,"data":"${'x'.repeat(1_100_000)}"}`)],
])('%s is not an answer', async (_name, reply) => {
  vi.stubGlobal('fetch', routedFetch({ workos: workosStub(), other: reply }));
  const failure = (await provisionCall(p, asha, 'products.list', {}).catch((e: unknown) => e)) as ProvisionError;
  expect(failure).toBeInstanceOf(ProvisionError);
  expect(failure.kind).toBe('garbled');
});

test('a refusal is logged by its code alone, and what it said is kept out of the log and out of every sentence', async () => {
  const canary = 'LEAK-CANARY asha@example.com cube-arena';
  vi.stubGlobal('fetch', routedFetch({ workos: workosStub(), other: () => Response.json({ ok: false, error: { code: 'boom<script>', message: canary } }, { status: 500 }) }));
  const failure = (await provisionCall(p, asha, 'product.enable', {}).catch((e: unknown) => e)) as ProvisionError;
  expect(failure).toMatchObject({ kind: 'refused', status: 500, code: 'boomscript' });
  const logged = JSON.stringify(vi.mocked(console.warn).mock.calls);
  expect(logged).toContain('boomscript');
  expect(logged).not.toContain('LEAK-CANARY');
  expect(logged).not.toContain('asha@example.com');
  const said = describeFailure(failure, 'product.enable').data;
  expect(JSON.stringify(said)).not.toContain('LEAK-CANARY');
});

/* ---- what is believed of the answer ---- */

const token = `wc_${'a'.repeat(64)}`;
const enabled = { productId: 'prod_1', slug: 'cube-arena', publicUrl: `${CHANGES}/cube-arena`, token, tokenId: 'tok_1' };

test('only an answer with a well-formed token and product counts as enabled', () => {
  expect(parseEnabled(enabled)).toEqual({ productId: 'prod_1', slug: 'cube-arena', token, tokenId: 'tok_1' });
  for (const bad of [
    null,
    [],
    {},
    { ...enabled, token: undefined },
    { ...enabled, token: 'wc_short' },
    { ...enabled, token: `wc_${'A'.repeat(64)}` },
    { ...enabled, token: `${token}x` },
    { ...enabled, token: 1 },
    { ...enabled, tokenId: '' },
    { ...enabled, productId: undefined },
    { ...enabled, productId: 'p'.repeat(201) },
    { ...enabled, slug: 'Cube Arena' },
    { ...enabled, slug: '../x' },
  ])
    expect(() => parseEnabled(bad), JSON.stringify(bad)).toThrow(ProvisionError);
});

test('the workspace list is checked and capped before anything goes to the browser', () => {
  const listed = parseWorkspaces({
    workspaces: [{ id: 'w1', name: 'Asha', products: [{ id: 'p1', name: 'Orbit', slug: 'orbit', krnlProject: { id: 'proj', name: 'Secret', url: 'https://os.krnl.studio/x' } }, { id: 'p2', name: 'Free', slug: 'free' }] }],
  });
  expect(listed).toEqual([
    { id: 'w1', name: 'Asha', products: [{ id: 'p1', name: 'Orbit', slug: 'orbit', krnlProjectId: 'proj' }, { id: 'p2', name: 'Free', slug: 'free', krnlProjectId: null }] },
  ]);
  for (const bad of [null, {}, { workspaces: 'x' }, { workspaces: [{ id: 'w', name: 'n' }] }, { workspaces: [{ id: '', name: 'n', products: [] }] }, { workspaces: Array.from({ length: 101 }, () => ({ id: 'w', name: 'n', products: [] })) }, { workspaces: [{ id: 'w', name: 'n', products: Array.from({ length: 501 }, () => ({ id: 'p', name: 'n', slug: 'ab' })) }] }])
    expect(() => parseWorkspaces(bad)).toThrow(ProvisionError);
  expect(parseRevoked({ revoked: true })).toBe(true);
  expect(parseRevoked({ revoked: false })).toBe(false);
  for (const bad of [null, {}, { revoked: 'true' }, { revoked: 1 }]) expect(() => parseRevoked(bad)).toThrow(ProvisionError);
});

/* ---- what a person reads ---- */

const refused = (status: number, code: string, detail = '') => new ProvisionError('refused', status, code, detail);

test('every way a call can fail becomes one of our sentences', () => {
  const say = (e: ProvisionError, command: 'products.list' | 'product.enable' | 'token.revoke' = 'product.enable') => describeFailure(e, command).data;
  const cases: [ProvisionError, string, string, ('products.list' | 'product.enable' | 'token.revoke')?][] = [
    [new ProvisionError('down'), 'service_unreachable', PROVISION_MESSAGES.unavailable],
    [new ProvisionError('timeout'), 'service_unreachable', PROVISION_MESSAGES.timedOut],
    [new ProvisionError('garbled', 200), 'service_unreachable', PROVISION_MESSAGES.garbled],
    [refused(401, 'unauthorized', 'Invalid KRNL assertion'), 'provision_rejected', PROVISION_MESSAGES.notAccepted],
    [refused(403, 'forbidden', 'Insufficient permission'), 'not_owner', PROVISION_MESSAGES.notOwner],
    [refused(404, 'not_found', 'Not found'), 'not_set_up', PROVISION_MESSAGES.notSetUp],
    [refused(404, 'not_found', 'product not found'), 'product_gone', PROVISION_MESSAGES.productGone],
    [refused(404, 'not_found', 'product not found'), 'not_set_up', PROVISION_MESSAGES.notSetUp, 'products.list'],
    [refused(503, 'not_configured', 'Provisioning is not set up on this server.'), 'not_set_up', PROVISION_MESSAGES.notSetUp],
    [refused(409, 'conflict', 'This product is already linked to another KRNL OS project.'), 'product_taken', PROVISION_MESSAGES.productTaken],
    [refused(409, 'conflict', 'This KRNL OS project is already linked to a product in this workspace.'), 'project_taken', PROVISION_MESSAGES.projectTaken],
    [refused(400, 'conflict', 'something new'), 'conflict', PROVISION_MESSAGES.clash],
    [refused(400, 'invalid_arguments', 'slug: This address is reserved'), 'address_reserved', PROVISION_MESSAGES.reserved],
    [refused(400, 'invalid_arguments', 'krnlProject.url: Use an address on KRNL OS'), 'bad_request', PROVISION_MESSAGES.invalid],
    [refused(400, 'limit', 'Token limit reached'), 'token_limit', PROVISION_MESSAGES.tokenLimit],
    [refused(500, 'internal', 'Request could not be completed'), 'service_error', PROVISION_MESSAGES.unavailable],
    [refused(418, '', ''), 'service_error', PROVISION_MESSAGES.unavailable],
  ];
  for (const [error, code, message, command] of cases) expect(say(error, command), `${error.status} ${error.code} ${error.detail}`).toEqual({ code, message });
});

test('a taken address reads as what changed? says it (KOB-45), with the free address to try, rebuilt from plain addresses only', () => {
  const taken = (detail: string) => describeFailure(refused(400, 'conflict', detail), 'product.enable').data;
  expect(taken('The address "cube-arena" is taken by another workspace. Try "cube-arena-2".')).toEqual({
    code: 'address_taken',
    message: 'The address "cube-arena" is taken by another workspace. Try "cube-arena-2".',
    suggestion: 'cube-arena-2',
  });
  expect(taken('The address "mine" is already used by another product in this workspace. Try "mine-2".')).toEqual({
    code: 'address_taken',
    message: 'The address "mine" is already used by another product in this workspace. Try "mine-2".',
    suggestion: 'mine-2',
  });
  // No free address to suggest: none is made up.
  expect(taken('The address "cube-arena" is taken by another workspace.')).toEqual({
    code: 'address_taken',
    message: 'The address "cube-arena" is taken by another workspace.',
  });
  // Anything that is not two plain addresses in the known sentences is not repeated.
  for (const detail of [
    'The address "<img src=x onerror=alert(1)>" is taken by another workspace. Try "x-2".',
    'The address "cube-arena" is taken by another workspace. Try "Visit https://evil.example".',
    'The address "cube-arena" is taken by asha@example.com. Try "cube-arena-2".',
    'The address "cube-arena" is taken by another workspace. Try "cube-arena-2". Also LEAK-CANARY.',
  ]) {
    const said = taken(detail);
    expect(said.code, detail).toBe('conflict');
    expect(JSON.stringify(said)).not.toMatch(/img|evil|asha|LEAK/);
  }
});
