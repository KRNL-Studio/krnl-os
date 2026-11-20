// Dev mode passes: KRNL OS signs them (lib/devmodePass.ts, the "pass" call in http.ts) and an app's
// @krnl/devmode checks them (packages/devmode/src/pass.ts). These run the package's own verifier
// against the key set KRNL OS serves, so the two halves are tested against each other, not a copy.
// It lives in tests/, not convex/, because the package's source is outside the server's typecheck.
import { exportJWK, generateKeyPair, decodeJwt, decodeProtectedHeader, type JWK } from 'jose';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { passVerifier, MAX_PASS_SECONDS } from '../../packages/devmode/src/index';
import { api } from '../convex/_generated/api';
import { setup, signIn } from './setup';
import { PASS_SECONDS, devmodeKeys } from '../convex/lib/devmodePass';

const ISSUER = 'https://os.krnl.test';
const APP = 'https://app.example.com';
const LOCAL = 'http://localhost:5173';

const keyNamed = async (kid: string): Promise<JWK> => {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  return { ...(await exportJWK(privateKey)), kid };
};
let A: JWK;
let B: JWK;
const useKeys = (...keys: JWK[]) => (process.env.ATLAS_DEVMODE_KEYS = JSON.stringify({ keys }));

const before = { url: process.env.ATLAS_PUBLIC_URL, keys: process.env.ATLAS_DEVMODE_KEYS };
beforeAll(async () => {
  A = await keyNamed('a-2026-10');
  B = await keyNamed('b-2027-01');
  // The configured address is the issuer, whatever host a request came in on.
  process.env.ATLAS_PUBLIC_URL = ISSUER;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => {
  for (const [k, v] of [['ATLAS_PUBLIC_URL', before.url], ['ATLAS_DEVMODE_KEYS', before.keys]] as const)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
});

async function world() {
  useKeys(A);
  const t = setup();
  const owner = await signIn(t, 'Rohit');
  const ws = await owner.mutation(api.workspaces.create, { name: 'KRNL' });
  const res = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'ResumeGuru' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId: ws });
  const priya = await signIn(t, 'Priya');
  await priya.mutation(api.rooms.enter, { code: display });
  const members = await owner.query(api.members.list, { workspaceId: ws });
  const priyaId = members.find((m) => m.member.name === 'Priya')!.member._id;
  const siteId = await owner.mutation(api.devmode.saveSite, { projectId: res, name: 'ResumeGuru app', origins: [APP, LOCAL] });
  const token = await priya.mutation(api.devmode.connect, { siteId, origin: APP });

  /** The frame's "pass" call, as src/devmode/embed/frame.ts makes it. */
  const pass = async (origin = APP, bearer = token) => {
    const r = await t.fetch('/api/devmode/call', {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ origin, action: 'pass', args: {} }),
    });
    return { status: r.status, headers: r.headers, ...((await r.json()) as { result?: { token: string; expiresAt: number }; error?: { code: string; message: string } }) };
  };
  /** The app's side: @krnl/devmode fetching KRNL OS's key set over "HTTP", here the real route. */
  const servedKeys = vi.fn(async () => t.fetch('/.well-known/devmode-jwks.json'));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== ISSUER || url.pathname !== '/.well-known/devmode-jwks.json') throw new Error(`unexpected fetch ${url}`);
    return servedKeys();
  });
  const verifierFor = (origin = APP, site: string = siteId) => passVerifier({ krnl: { issuer: ISSUER }, origin, site });
  return { t, owner, ws, res, priya, priyaId, siteId, token, pass, servedKeys, verifierFor };
}

test('a connected member gets a pass for exactly the origin they connected on, and the app accepts it', async () => {
  const { pass, priyaId, siteId, verifierFor } = await world();
  const before = Date.now();
  const r = await pass();
  expect(r.status).toBe(200);
  expect(r.headers.get('cache-control')).toBe('no-store');
  const { token, expiresAt } = r.result!;

  expect(decodeProtectedHeader(token)).toEqual({ alg: 'ES256', kid: 'a-2026-10', typ: 'JWT' });
  const claims = decodeJwt(token);
  expect(claims).toMatchObject({ iss: ISSUER, aud: APP, sub: priyaId, site: siteId, scope: 'devmode' });
  expect(claims.exp! - claims.iat!).toBe(PASS_SECONDS);
  expect(PASS_SECONDS).toBeLessThanOrEqual(MAX_PASS_SECONDS);
  expect(Math.abs(claims.iat! * 1000 - before)).toBeLessThan(5_000);
  expect(expiresAt).toBe(claims.exp! * 1000);
  expect(claims.jti).toEqual(expect.any(String));

  expect(await verifierFor()(token)).toEqual({ member: priyaId, site: siteId, origin: APP, jti: claims.jti, expiresAt: new Date(expiresAt) });
});

test('every pass carries its own random jti, so an app can refuse one it has already seen (KOB-7)', async () => {
  const { pass } = await world();
  const jtis = (await Promise.all([pass(), pass(), pass()])).map((r) => decodeJwt(r.result!.token).jti);
  expect(new Set(jtis).size).toBe(3);
  // A version 4 UUID: 122 random bits, not a counter or a clock.
  for (const jti of jtis) expect(jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('the app refuses a pass made for another origin, another site, or after 300 seconds', async () => {
  const { owner, ws, pass, verifierFor } = await world();
  const { token } = (await pass()).result!;
  // The same site's other address, and a stranger's.
  expect(await verifierFor(LOCAL)(token)).toBeNull();
  expect(await verifierFor('https://evil.example')(token)).toBeNull();
  expect(await verifierFor(`${APP}:8443`)(token)).toBeNull();
  // Another site that happens to run on the same address in another project.
  const other = await owner.mutation(api.projects.create, { workspaceId: ws, name: 'Other' });
  const otherSite = await owner.mutation(api.devmode.saveSite, { projectId: other, name: 'Other app', origins: [APP] });
  expect(await verifierFor(APP, otherSite)(token)).toBeNull();

  const verify = verifierFor();
  expect(await verify(token)).not.toBeNull();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + (PASS_SECONDS + 1) * 1000 });
  expect(await verify(token)).toBeNull();
});

test('a pass is only for the origin the browser was approved on', async () => {
  const { pass } = await world();
  // Priya's browser connected on APP; the same token asking from LOCAL is a stranger.
  expect((await pass(LOCAL)).status).toBe(401);
  expect((await pass(APP, 'krnl_dev_not-a-real-token')).status).toBe(401);
});

test('only members who can still edit issues where the site files get one', async () => {
  const { owner, res, priya, priyaId, siteId, pass } = await world();
  expect((await pass()).status).toBe(200);

  // Dropping to view only: Priya still sees pins, but test accounts and scenarios need edit.
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: { chat: 'edit', issues: 'view', docs: 'edit', boards: 'edit', agents: 'none' } });
  const viewer = await pass();
  expect(viewer.status).toBe(403);
  expect(viewer.error?.message).toMatch(/not test as other accounts/);
  await owner.mutation(api.members.setAccess, { memberId: priyaId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'none' } });
  expect((await pass()).status).toBe(200);

  // Filing into a folder Priya is not let into: she can no longer see issues where the site files.
  const folderId = await owner.mutation(api.folders.create, { projectId: res, name: 'Private' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP, LOCAL], folderId });
  expect((await pass()).status).toBe(401);
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP, LOCAL] });
  expect((await pass()).status).toBe(200);

  // Removing the address, then the site, then the member: each stops passes at once.
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [LOCAL] });
  expect((await pass()).status).toBe(401);
  await owner.mutation(api.devmode.saveSite, { projectId: res, siteId, name: 'ResumeGuru app', origins: [APP, LOCAL] });
  const fresh = await priya.mutation(api.devmode.connect, { siteId, origin: APP });
  expect((await pass(APP, fresh)).status).toBe(200);
  await owner.mutation(api.members.remove, { memberId: priyaId });
  expect((await pass(APP, fresh)).status).toBe(401);
});

test('passes are rate limited per member', async () => {
  const { pass } = await world();
  // The bucket gives back one pass every 2 s. Time stands still here, so a slow machine cannot refill it (KOB-131).
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const statuses: number[] = [];
  for (let i = 0; i < 31; i++) statuses.push((await pass()).status);
  expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
  expect(statuses[30]).toBe(429);
  now += 2_000;
  expect((await pass()).status).toBe(200);
  expect((await pass()).status).toBe(429);
});

test('the key set holds public halves only, and is empty when passes are off', async () => {
  const { t, pass } = await world();
  const served = await t.fetch('/.well-known/devmode-jwks.json');
  expect(served.status).toBe(200);
  expect(served.headers.get('cache-control')).toBe('public, max-age=300');
  const { keys } = (await served.json()) as { keys: JWK[] };
  expect(keys).toEqual([{ kty: 'EC', crv: 'P-256', x: A.x, y: A.y, kid: 'a-2026-10', alg: 'ES256', use: 'sig' }]);
  expect(JSON.stringify(keys)).not.toContain(A.d!);

  delete process.env.ATLAS_DEVMODE_KEYS;
  expect(await (await t.fetch('/.well-known/devmode-jwks.json')).json()).toEqual({ keys: [] });
  const off = await pass();
  expect(off.status).toBe(503);
  expect(off.error?.code).toBe('not_configured');
});

test('keys that are set but unusable fail loudly without printing them', async () => {
  const { t } = await world();
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const bad of [
      'not json',
      JSON.stringify({ keys: [] }),
      JSON.stringify({ keys: [{ ...A, d: undefined }] }),
      JSON.stringify({ keys: [{ ...A, kid: undefined }] }),
      JSON.stringify({ keys: [A, { ...B, kid: A.kid }] }),
      JSON.stringify({ keys: [{ kty: 'oct', k: 'c2VjcmV0', kid: 'x' }] }),
    ]) {
      process.env.ATLAS_DEVMODE_KEYS = bad;
      await expect(devmodeKeys()).rejects.toThrow(/ATLAS_DEVMODE_KEYS/);
      const r = await t.fetch('/.well-known/devmode-jwks.json');
      expect(r.status).toBe(503);
      expect(await r.text()).not.toContain(A.d!);
    }
    for (const call of errors.mock.calls) expect(String(call[0])).not.toContain(A.d!);
  } finally {
    errors.mockRestore();
  }
});

test('the Dev mode page is told whether this server can sign, so an empty key set is not silent', async () => {
  const { t } = await world();
  expect(await t.query(api.devmode.signing, {})).toBe(true);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const empty of [undefined, '', JSON.stringify({ keys: [] }), 'not json']) {
      if (empty === undefined) delete process.env.ATLAS_DEVMODE_KEYS;
      else process.env.ATLAS_DEVMODE_KEYS = empty;
      expect(await t.query(api.devmode.signing, {}), JSON.stringify(empty)).toBe(false);
    }
  } finally {
    errors.mockRestore();
  }
  useKeys(B);
  expect(await t.query(api.devmode.signing, {})).toBe(true);
});

test('keys rotate by kid: the new key signs, old passes last until the old key is dropped', async () => {
  const { pass, verifierFor, servedKeys, siteId } = await world();
  const verify = verifierFor();
  const old = (await pass()).result!.token;
  expect(decodeProtectedHeader(old).kid).toBe('a-2026-10');
  expect(await verify(old)).not.toBeNull();

  // Rotate: B goes first and signs; A stays published so passes already out keep working.
  useKeys(B, A);
  const next = (await pass()).result!.token;
  expect(decodeProtectedHeader(next).kid).toBe('b-2027-01');
  // The app has never seen B: an unknown kid makes it fetch the set again (after jose's 30 s cooldown).
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31_000 });
  expect(await verify(next)).toMatchObject({ site: siteId });
  expect(await verify(old)).toMatchObject({ site: siteId });
  expect(servedKeys).toHaveBeenCalledTimes(2);

  // A dropped: an app that loads the set now no longer accepts A's passes, and still takes B's.
  useKeys(B);
  const later = verifierFor();
  expect(await later(old)).toBeNull();
  expect(await later(next)).toMatchObject({ site: siteId });
});
