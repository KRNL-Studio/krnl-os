// KOB-8 step 4: Enable releases. KRNL OS makes the product and the token in what changed? for a project, on the
// real engine, against a stand-in what changed? that checks the assertion the way lib/server/krnl-provision.ts
// does (tests/helpers/provision-standin.mjs). WorkOS is a stand-in too.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ConvexError } from 'convex/values';
import { decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import postgres from 'postgres';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { seal, unseal } from './lib/whatChanged';
import { MAX_PRODUCTS, linksOf } from './whatChanged';
import { DECIDE_IN_A_RUN } from './deleteForever';
import { runDueJobs } from '../server/engine/runtime';
import { setup } from '../tests/setup';
import { CHANGES, OS, S1, S2, enableEnv, routedFetch, whatChanged, workosStub, type Standin } from '../tests/helpers/provisioning';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const key = (secret: string) => new TextEncoder().encode(secret);
const PEOPLE = {
  asha: { sub: 'user_01ASHA', name: 'Asha Rao', email: 'asha@example.com' },
  bea: { sub: 'user_02BEA', name: 'Bea Bose', email: 'bea@example.com' },
  eli: { sub: 'user_03ELI', name: 'Eli Edit', email: 'eli@example.com' },
  vic: { sub: 'user_04VIC', name: 'Vic View', email: 'vic@example.com' },
  ben: { sub: 'user_05BEN', name: 'Ben Blocked', email: 'ben@example.com' },
  nia: { sub: 'user_06NIA', name: 'Nia Nobody', email: 'nia@example.com' },
} as const;

/** A KRNL OS that can enable releases, with a project and the people around it:
 *  asha owns it, bea is an admin, eli can edit, vic can view, ben has no access to issues, nia is in no workspace. */
async function world(options: { fetch?: Parameters<typeof routedFetch>[0]['before']; secrets?: string[] } = {}) {
  enableEnv();
  const t = setup({ currentRunner: true });
  const workos = workosStub();
  for (const p of Object.values(PEOPLE)) workos.person(p.sub, { email: p.email, first_name: p.name.split(' ')[0], last_name: p.name.split(' ')[1] });
  const standin = whatChanged(options.secrets);
  const fetch = routedFetch({ workos, whatChanged: standin, before: options.fetch });
  vi.stubGlobal('fetch', fetch);
  const as = async (who: (typeof PEOPLE)[keyof typeof PEOPLE]) => {
    const person = t.withIdentity({ name: who.name, email: who.email, tokenIdentifier: `test|${who.sub}`, subject: who.sub });
    await person.mutation(api.users.ensure, {});
    return person;
  };
  const asha = await as(PEOPLE.asha);
  const [bea, eli, vic, ben, nia] = [await as(PEOPLE.bea), await as(PEOPLE.eli), await as(PEOPLE.vic), await as(PEOPLE.ben), await as(PEOPLE.nia)];
  const workspaceId = await asha.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId: Id<'projects'> = await asha.mutation(api.projects.create, { workspaceId, name: 'Cube Arena' });
  const memberOf: Record<string, Id<'members'>> = {};
  await t.run(async (ctx: any) => {
    for (const [who, role, level] of [
      [PEOPLE.bea, 'admin', 'edit'],
      [PEOPLE.eli, 'member', 'edit'],
      [PEOPLE.vic, 'member', 'view'],
      [PEOPLE.ben, 'member', 'none'],
    ] as const) {
      const user = await ctx.db.query('users').withIndex('by_tokenIdentifier', (q: any) => q.eq('tokenIdentifier', `test|${who.sub}`)).unique();
      const id = await ctx.db.insert('members', { workspaceId, userId: user._id, name: who.name, kind: 'human', role });
      memberOf[who.sub] = id;
      await ctx.db.insert('grants', { workspaceId, memberId: id, projectId, perms: { chat: 'none', issues: level, docs: level, boards: 'none', agents: 'none' } });
    }
  });
  const links = async () => linksOf((await t.run((ctx) => ctx.db.get('projects', projectId)))!);
  /** The project's one link, for the tests of a project with one product at most. */
  const stored = async () => {
    const all = await links();
    if (all.length > 1) throw new Error(`Expected one link, found ${all.length}`);
    return all[0];
  };
  const status = (who = asha) => who.query(api.whatChanged.status, { projectId });
  const personal = standin.personalId(PEOPLE.asha.email);
  return { t, workos, standin, fetch, asha, bea, eli, vic, ben, nia, workspaceId, projectId, memberOf, links, stored, status, personal };
}
type World = Awaited<ReturnType<typeof world>>;

/** The ConvexError data of a refusal. */
async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => {
      throw new Error('Expected a refusal');
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return (error as ConvexError<{ code: string; message: string; suggestion?: string }>).data;
}

const enableArgs = (w: World, over: Record<string, unknown> = {}) => ({ projectId: w.projectId, workspaceId: w.personal, slug: 'cube-arena', ...over });
/** The provisioning requests what changed? has had. */
const commands = (s: Standin) => s.calls.filter((c) => c.path === '/api/integration/krnl/provision').map((c) => c.command);
const jwtOf = (call: { authorization: string | null }) => (call.authorization ?? '').replace(/^KRNL /, '');

/* ---- the assertion ---- */

test('the assertion names the person who pressed the button, for 60 seconds, signed with the first secret', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.products, { projectId: w.projectId });
  const [call] = w.standin.calls;
  // what changed? accepted it. Its stand-in checks typ, alg, signature, iss, aud, lifetime and every claim by hand.
  expect(call.status).toBe(200);
  expect(call.identity).toMatchObject({ sub: PEOPLE.asha.sub, email: PEOPLE.asha.email });
  const jwt = jwtOf(call);
  expect(decodeProtectedHeader(jwt)).toEqual({ alg: 'HS256', typ: 'krnl-provision+jwt' });
  const claims = decodeJwt(jwt);
  expect(Object.keys(claims).sort()).toEqual(['aud', 'email', 'email_verified', 'exp', 'iat', 'iss', 'jti', 'name', 'sub']);
  expect(claims).toMatchObject({ iss: OS, aud: `${CHANGES}/api/integration/krnl/provision`, sub: PEOPLE.asha.sub, email: PEOPLE.asha.email, email_verified: true, name: 'Asha Rao' });
  expect(claims.exp! - claims.iat!).toBe(60);
  expect(Math.abs(claims.iat! - Date.now() / 1000)).toBeLessThan(30);
  await jwtVerify(jwt, key(S1), { algorithms: ['HS256'] });
  await expect(jwtVerify(jwt, key(S2))).rejects.toThrow();
});

test('during a rotation the first secret in the list signs, and a what changed? that only knows the second refuses', async () => {
  const w = await world();
  vi.stubEnv('WHAT_CHANGED_SECRET', `${S1},${S2}`);
  await w.asha.action(api.whatChanged.products, { projectId: w.projectId });
  await jwtVerify(jwtOf(w.standin.calls[0]), key(S1));
  vi.stubEnv('WHAT_CHANGED_SECRET', `${S2},${S1}`);
  // The stand-in accepts S1 only (a what changed? that has not taken the new secret yet): the new first secret is refused.
  const said = await refusal(w.asha.action(api.whatChanged.products, { projectId: w.projectId }));
  expect(said.code).toBe('provision_rejected');
  expect(w.standin.calls[1].status).toBe(401);
});

test('the assertion is made for the caller only: another person\'s request cannot produce it, and nothing in the request can change who it names', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.products, { projectId: w.projectId });
  await w.bea.action(api.whatChanged.products, { projectId: w.projectId });
  await w.asha.action(api.whatChanged.products, { projectId: w.projectId });
  const [first, second, third] = w.standin.calls;
  expect(first.identity).toMatchObject({ sub: PEOPLE.asha.sub, email: PEOPLE.asha.email });
  expect(second.identity).toMatchObject({ sub: PEOPLE.bea.sub, email: PEOPLE.bea.email });
  expect(third.identity).toMatchObject({ sub: PEOPLE.asha.sub });
  // Bea's own workspace, not Asha's: what changed? acted as Bea.
  expect(decodeJwt(jwtOf(second)).sub).toBe(PEOPLE.bea.sub);
  // Never the same assertion twice, and none kept from one request to the next.
  const ids = [first, second, third].map((c) => decodeJwt(jwtOf(c)).jti);
  expect(new Set(ids).size).toBe(3);
  expect(new Set([first, second, third].map(jwtOf)).size).toBe(3);
  // The arguments cannot name anyone: extra fields are refused before anything runs.
  const before = w.standin.calls.length;
  for (const extra of [{ sub: PEOPLE.asha.sub }, { email: PEOPLE.asha.email }, { emailVerified: true }, { email_verified: true }, { assertion: jwtOf(first) }, { authorization: first.authorization }])
    await expect(w.bea.action(api.whatChanged.enable, { ...enableArgs(w), ...extra })).rejects.toThrow(/ArgumentValidationError|extra field|Object contains extra field/i);
  expect(w.standin.calls.length).toBe(before);
});

test('the email and the verified flag are WorkOS\'s, not the sign-in token\'s and not the browser\'s', async () => {
  const w = await world();
  // The browser told KRNL OS another address for Bea when she signed in; the token says a third; WorkOS says the truth.
  await w.bea.mutation(api.users.ensure, { email: 'asha@example.com', name: 'Not Bea' });
  w.workos.person(PEOPLE.bea.sub, { email: 'bea@real.example', first_name: 'Bea', last_name: 'Bose', email_verified: true });
  await w.bea.action(api.whatChanged.products, { projectId: w.projectId });
  expect(w.standin.calls[0].identity).toMatchObject({ sub: PEOPLE.bea.sub, email: 'bea@real.example' });
  expect(JSON.stringify(decodeJwt(jwtOf(w.standin.calls[0])))).not.toContain('asha@example.com');
  // WorkOS was asked about the signed-in person's own id and nobody else's.
  expect(w.workos.calls).toEqual([`GET /user_management/users/${PEOPLE.bea.sub}`]);
});

test.each([
  ['false', false],
  ['missing', undefined],
  ['the word true', 'true'],
])('an email WorkOS reports as %s is not vouched for, says so, and makes no call to what changed?', async (_name, flag) => {
  const w = await world();
  w.workos.person(PEOPLE.asha.sub, { email: PEOPLE.asha.email, email_verified: flag });
  for (const call of [
    () => w.asha.action(api.whatChanged.products, { projectId: w.projectId }),
    () => w.asha.action(api.whatChanged.enable, enableArgs(w)),
  ]) {
    const said = await refusal(call());
    expect(said.code).toBe('email_unverified');
    expect(said.message).toContain('has not been verified');
  }
  expect(w.standin.calls).toEqual([]);
  expect((await w.status()).linked).toBe(false);
});

test('WorkOS unavailable stops the enable with a plain message and no call to what changed?', async () => {
  const w = await world();
  w.workos.fail = 503;
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(said.code).toBe('account_unavailable');
  expect(w.standin.calls).toEqual([]);
  expect(await w.stored()).toBeUndefined();
});

/* ---- who may enable ---- */

test('a member without link rights is refused before WorkOS or what changed? hear anything', async () => {
  const w = await world();
  const refused: [string, typeof w.asha][] = [
    ['editor', w.eli],
    ['viewer', w.vic],
    ['no project access', w.ben],
    ['not in the workspace', w.nia],
  ];
  for (const [who, person] of refused) {
    for (const call of [
      () => person.action(api.whatChanged.products, { projectId: w.projectId }),
      () => person.action(api.whatChanged.enable, enableArgs(w)),
    ])
      await expect(call(), who).rejects.toThrow();
  }
  expect(w.fetch).not.toHaveBeenCalled();
  expect(w.standin.calls).toEqual([]);
  expect(await w.stored()).toBeUndefined();
  // An owner or admin may; the others can see only that Enable is not theirs.
  expect(await w.status(w.asha)).toMatchObject({ canManage: true, provisioning: CHANGES });
  expect(await w.status(w.bea)).toMatchObject({ canManage: true, provisioning: CHANGES });
  expect(await w.status(w.eli)).toMatchObject({ canManage: false, provisioning: null });
  expect(await w.status(w.vic)).toMatchObject({ canManage: false, provisioning: null });
});

test('a removed member and an agent are refused', async () => {
  const w = await world();
  await w.t.run((ctx: any) => ctx.db.patch('members', w.memberOf[PEOPLE.bea.sub], { removed: true }));
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w))).rejects.toThrow(/not in this workspace/);
  expect(w.fetch).not.toHaveBeenCalled();
});

test('it is off, and only the manual form is offered, when this server cannot do it', async () => {
  for (const over of [
    { WHAT_CHANGED_ORIGIN: undefined },
    { WHAT_CHANGED_SECRET: undefined },
    { WHAT_CHANGED_SECRET: 'too-short' },
    { WORKOS_API_KEY: undefined },
    { ATLAS_PUBLIC_URL: undefined },
  ]) {
    const w = await world();
    enableEnv(over);
    expect(await w.status(), JSON.stringify(over)).toMatchObject({ canManage: true, provisioning: null });
    const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
    expect(said.code).toBe('not_configured');
    await expect(w.asha.action(api.whatChanged.products, { projectId: w.projectId })).rejects.toThrow(/not set up/);
    expect(w.fetch).not.toHaveBeenCalled();
    expect(await w.stored()).toBeUndefined();
  }
});

/* ---- products.list ---- */

test('the person\'s own workspace comes first, then the others they own, and a product held by another project is marked', async () => {
  const w = await world();
  const own = w.standin.addProduct(w.personal, 'Orbit', 'orbit');
  const held = w.standin.addProduct(w.personal, 'Held', 'held', { krnlProject: { id: 'proj_other', name: 'Someone else\'s secret project', url: `${OS}/x` } });
  // Held while a token enable made for that project is live, as what changed? counts it.
  w.standin.tokens.push({ id: 'tok_other', workspaceId: w.personal, productId: held.id, token: `wc_${'0f'.repeat(32)}`, name: 'KRNL OS: x', krnlProject: 'proj_other', revokedAt: null });
  w.standin.addProduct(w.personal, 'Mine', 'mine', { krnlProject: { id: w.projectId, name: 'Cube Arena', url: `${OS}/y` } });
  w.standin.addWorkspace('ws_shared', 'Shared studio', [PEOPLE.asha.sub]);
  w.standin.addProduct('ws_shared', 'Harbour', 'harbour');
  w.standin.addWorkspace('ws_theirs', 'Theirs', [PEOPLE.bea.sub]);
  w.standin.addProduct('ws_theirs', 'Secret', 'secret');
  const listed = await w.asha.action(api.whatChanged.products, { projectId: w.projectId });
  expect(listed.map((x: any) => x.id)).toEqual([w.personal, 'ws_shared']);
  expect(listed[0].products.map((x: any) => [x.name, x.linkedElsewhere])).toEqual([
    ['Orbit', false],
    ['Held', true],
    ['Mine', false],
  ]);
  expect(listed[0].products[0].id).toBe(own.id);
  const text = JSON.stringify(listed);
  for (const hidden of ['Secret', 'secret project', 'proj_other', 'krnlProject']) expect(text).not.toContain(hidden);
});

/* ---- enable ---- */

test('Enable makes the product and token, and saves the link as a manual link is saved, plus the token id', async () => {
  const w = await world();
  const made = await w.asha.action(api.whatChanged.enable, enableArgs(w));
  expect(made).toEqual({ productId: expect.any(String), slug: 'cube-arena', publicUrl: `${CHANGES}/cube-arena`, notice: null });
  expect(commands(w.standin)).toEqual(['product.enable']);
  const sent = w.standin.calls[0].args;
  expect(sent).toEqual({
    workspaceId: w.personal,
    krnlProject: { id: w.projectId, name: 'Cube Arena', url: `${OS}/w/${w.workspaceId}/p/${w.projectId}/releases` },
    slug: 'cube-arena',
    // Each enable names itself, so a token whose answer is lost can still be ended (KOB-119).
    enableId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  const [token] = w.standin.liveTokens();
  // Settled by the save that keeps the token.
  expect(await openEnables(w)).toEqual([]);
  const link = await w.stored();
  expect(link).toEqual({ origin: CHANGES, productId: made.productId, credential: expect.any(String), tokenId: token.id, workspaceId: w.personal, name: 'Cube Arena', slug: 'cube-arena', change: expect.any(String) });
  // Sealed as a manual link is, and bound to the project.
  expect(link.credential).not.toContain(token.token);
  expect(unseal(link.credential, w.projectId)).toBe(token.token);
  expect(() => unseal(link.credential, 'another-project')).toThrow();
  expect(await w.status()).toMatchObject({ linked: true, products: [{ origin: CHANGES, productId: made.productId, name: 'Cube Arena', slug: 'cube-arena' }] });
  // The token works through the ordinary dispatcher, with the member's role as a ceiling.
  const snapshot = await w.eli.action(api.whatChanged.command, { projectId: w.projectId, command: 'workspace.get', args: {} });
  expect(snapshot.ok).toBe(true);
  expect((snapshot.data as { products: { id: string }[] }).products[0].id).toBe(made.productId);
  // The secret and token are nowhere in what the browser can read.
  expect(JSON.stringify(await w.status())).not.toContain(token.token);
});

test('the address and workspace come from the person, the project name and address from the project', async () => {
  const w = await world();
  await w.t.run((ctx: any) => ctx.db.patch('projects', w.projectId, { name: 'Cube  Arena\n2' }));
  await w.asha.action(api.whatChanged.enable, { projectId: w.projectId, workspaceId: w.personal });
  expect(w.standin.calls[0].args).toEqual({
    workspaceId: w.personal,
    krnlProject: { id: w.projectId, name: 'Cube Arena 2', url: `${OS}/w/${w.workspaceId}/p/${w.projectId}/releases` },
    enableId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect(w.standin.products[0].slug).toBe('cube-arena-2');
});

test('a new product starts in the zone the browser sent, and one this server does not know is left out (KOB-53)', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w, { timezone: 'Asia/Kolkata' }));
  expect(w.standin.calls[0].args).toMatchObject({ slug: 'cube-arena', timezone: 'Asia/Kolkata' });
  expect(w.standin.products[0].timezone).toBe('Asia/Kolkata');

  // A zone with no place in it, or none Intl knows, is not sent, and the product is in UTC.
  for (const timezone of ['Mars/Olympus', '+05:30', 'CET', 'GMT', 'EST', ' ', 'Europe/' + 'x'.repeat(100)]) {
    const odd = await world();
    const made = await odd.asha.action(api.whatChanged.enable, enableArgs(odd, { timezone }));
    expect(made.slug, timezone).toBe('cube-arena');
    expect(odd.standin.calls[0].args, timezone).not.toHaveProperty('timezone');
    expect(odd.standin.products[0].timezone, timezone).toBe('UTC');
  }
  // One it knows by an old name is sent as the browser named it, and what changed? spells it as listed.
  const old = await world();
  await old.asha.action(api.whatChanged.enable, enableArgs(old, { timezone: 'Asia/Calcutta' }));
  expect(old.standin.calls[0].args).toMatchObject({ timezone: 'Asia/Calcutta' });
  expect(old.standin.products[0].timezone).toBe('Asia/Kolkata');
});

test.each([
  ['an address with capitals', { slug: 'Cube Arena' }],
  ['an address of one letter', { slug: 'a' }],
  ['an address with a slash', { slug: 'a/b' }],
  ['no workspace', { workspaceId: ' ' }],
  ['a workspace id that is far too long', { workspaceId: 'w'.repeat(201) }],
  ['a blank product id', { productId: '  ' }],
])('%s is refused here, and nothing is asked of anyone', async (_name, over) => {
  const w = await world();
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w, over)));
  expect(said.code).toBe('bad_request');
  expect(w.fetch).not.toHaveBeenCalled();
});

test('without the encryption key nothing is made, because a token that cannot be kept must not exist', async () => {
  const w = await world();
  enableEnv({ WHAT_CHANGED_ENCRYPTION_KEY: undefined });
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(said.code).toBe('not_configured');
  expect(w.fetch).not.toHaveBeenCalled();
});

test('a taken address shows what changed?\'s message and the free address it suggests, and nothing is saved', async () => {
  const w = await world();
  w.standin.addWorkspace('ws_theirs', 'Theirs', [PEOPLE.bea.sub]);
  w.standin.addProduct('ws_theirs', 'Theirs', 'cube-arena');
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(said).toEqual({
    code: 'address_taken',
    message: 'The address "cube-arena" is taken by another workspace. Try "cube-arena-2".',
    suggestion: 'cube-arena-2',
  });
  expect(await w.stored()).toBeUndefined();
  expect(w.standin.tokens).toEqual([]);
  // Taking the suggestion works.
  const made = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'cube-arena-2' }));
  expect(made.slug).toBe('cube-arena-2');
  // The same in the person's own workspace.
  const w2 = await world();
  w2.standin.addProduct(w2.personal, 'Mine already', 'mine');
  const own = await refusal(w2.asha.action(api.whatChanged.enable, enableArgs(w2, { slug: 'mine' })));
  expect(own.message).toBe('The address "mine" is already used by another product in this workspace. Try "mine-2".');
});

/** Ways what changed? can be down or refuse. None may leave a link behind, and none may show its own words. */
const CANARY = 'LEAK-CANARY';
const FAILURES: [string, (s: Standin) => void, string][] = [
  ['down', (s) => (s.override = () => 'drop'), 'service_unreachable'],
  ['a 401', (s) => (s.override = () => Response.json({ ok: false, error: { code: 'unauthorized', message: CANARY } }, { status: 401 })), 'provision_rejected'],
  ['a 403', (s) => (s.override = () => Response.json({ ok: false, error: { code: 'forbidden', message: CANARY } }, { status: 403 })), 'not_owner'],
  ['a 404', (s) => (s.override = () => Response.json({ ok: false, error: { code: 'not_found', message: CANARY } }, { status: 404 })), 'not_set_up'],
  ['a 409', (s) => (s.override = () => Response.json({ ok: false, error: { code: 'conflict', message: `${CANARY} another KRNL OS project` } }, { status: 409 })), 'product_taken'],
  ['a 429', (s) => (s.override = () => Response.json({ ok: false, error: { code: 'rate', message: CANARY } }, { status: 429 })), 'service_error'],
  ['a 500', (s) => (s.override = () => Response.json({ ok: false, error: { code: 'internal', message: CANARY } }, { status: 500 })), 'service_error'],
  ['a 502 page', (s) => (s.override = () => new Response(`<html>${CANARY}</html>`, { status: 502 })), 'service_unreachable'],
  ['a 200 with no token', (s) => (s.override = () => Response.json({ ok: true, data: { productId: 'p', slug: 'cube-arena', publicUrl: CANARY, tokenId: 't' } })), 'service_unreachable'],
  ['a 200 with a bad token', (s) => (s.override = () => Response.json({ ok: true, data: { productId: 'p', slug: 'cube-arena', publicUrl: CANARY, tokenId: 't', token: CANARY } })), 'service_unreachable'],
  ['a 200 that is not JSON', (s) => (s.override = () => new Response(CANARY)), 'service_unreachable'],
];
test.each(FAILURES)('what changed? %s: the dialog says so in our words and nothing is saved', async (_name, break_, code) => {
  const w = await world();
  break_(w.standin);
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(said.code).toBe(code);
  expect(JSON.stringify(said)).not.toContain(CANARY);
  expect(await w.stored()).toBeUndefined();
  expect((await w.status()).linked).toBe(false);
  // What it said went nowhere, not even the log; its code and status did.
  expect(JSON.stringify([...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls])).not.toContain(CANARY);
  // And once it is back, the same press works.
  w.standin.override = null;
  const made = await w.asha.action(api.whatChanged.enable, enableArgs(w));
  expect(made.slug).toBe('cube-arena');
  expect((await w.status()).linked).toBe(true);
});

test('what changed? timing out saves nothing', async () => {
  let slow = true;
  const w = await world({
    fetch: (request) => {
      if (slow && new URL(request.url).origin === CHANGES) throw new DOMException('The operation timed out', 'TimeoutError');
    },
  });
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(said.code).toBe('service_unreachable');
  expect(said.message).toContain('did not answer in time');
  expect(await w.stored()).toBeUndefined();
  slow = false;
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  expect((await w.status()).linked).toBe(true);
});

test('a failed save after the token was made revokes that token, so none stays live that no one holds', async () => {
  const w = await world();
  const original = w.standin.handle;
  // The moment what changed? answers, the change's time is up and another takes the project, so the link cannot be kept.
  w.standin.handle = async (request: Request) => {
    const response = await original(request);
    if (new URL(request.url).pathname.endsWith('/provision'))
      await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'newer', until: Date.now() + 60_000 } }));
    return response;
  };
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w, { workspaceId: w.standin.personalId(PEOPLE.bea.email) }))).rejects.toThrow(/still going/);
  expect(await w.stored()).toBeUndefined();
  expect(w.standin.tokens).toHaveLength(1);
  expect(w.standin.liveTokens()).toEqual([]);
});

test('enabling again returns the same product with a new token, the old one revoked by what changed?, and the stored link updated', async () => {
  const w = await world();
  const first = await w.asha.action(api.whatChanged.enable, enableArgs(w));
  const before = await w.stored();
  const oldToken = unseal(before.credential, w.projectId);
  const second = await w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: first.productId, slug: undefined }));
  expect(second.productId).toBe(first.productId);
  expect(second.notice).toBeNull();
  const after = await w.stored();
  const newToken = unseal(after.credential, w.projectId);
  expect(newToken).not.toBe(oldToken);
  expect(after.tokenId).not.toBe(before.tokenId);
  expect(after).toMatchObject({ origin: CHANGES, productId: first.productId, workspaceId: w.personal });
  // The old token is dead in what changed?, the new one is the only live one, and the link works.
  expect(w.standin.liveTokens().map((t) => t.token)).toEqual([newToken]);
  expect(w.standin.tokens.find((t) => t.token === oldToken)?.revokedAt).not.toBeNull();
  expect((await w.asha.action(api.whatChanged.command, { projectId: w.projectId, command: 'workspace.get', args: {} })).ok).toBe(true);
  // what changed? settled it itself: KRNL OS did not need to ask for the old token to be revoked.
  expect(commands(w.standin)).toEqual(['product.enable', 'product.enable']);
  expect(w.standin.products).toHaveLength(1);
});

test('enabling over a link made by hand revokes the hand-made token, and a failure to is said', async () => {
  const w = await world();
  const product = w.standin.addProduct(w.personal, 'Cube Arena', 'cube-arena');
  const hand = `wc_${'ab'.repeat(32)}`;
  w.standin.tokens.push({ id: 'tok_hand', workspaceId: w.personal, productId: product.id, token: hand, name: 'By hand', revokedAt: null });
  await w.asha.action(api.whatChanged.link, { projectId: w.projectId, origin: CHANGES, productId: product.id, token: hand });
  expect(await w.stored()).toMatchObject({ productId: product.id });
  expect((await w.stored()).tokenId).toBeUndefined();

  const made = await w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: product.id }));
  expect(made).toMatchObject({ productId: product.id, notice: null });
  // The workspace was found from the product, since a link made by hand does not know it.
  expect(commands(w.standin)).toEqual(['product.enable', 'products.list', 'token.revoke']);
  expect(w.standin.calls.at(-1)!.args).toEqual({ workspaceId: w.personal, token: hand });
  expect(w.standin.tokens.find((t) => t.token === hand)!.revokedAt).not.toBeNull();
  const link = await w.stored();
  expect(link).toMatchObject({ productId: product.id, workspaceId: w.personal });
  expect(link.tokenId).toBeDefined();
  expect(w.standin.liveTokens()).toHaveLength(1);

  // The same, but the hand-made token cannot be revoked: the new link is saved and the person is told.
  const x = await world();
  const p2 = x.standin.addProduct(x.personal, 'Cube Arena', 'cube-arena');
  const hand2 = `wc_${'cd'.repeat(32)}`;
  x.standin.tokens.push({ id: 'tok_hand2', workspaceId: x.personal, productId: p2.id, token: hand2, name: 'By hand', revokedAt: null });
  await x.asha.action(api.whatChanged.link, { projectId: x.projectId, origin: CHANGES, productId: p2.id, token: hand2 });
  const original = x.standin.override;
  x.standin.override = (call) => (call.command === 'token.revoke' ? 'drop' : original?.(call));
  const kept = await x.asha.action(api.whatChanged.enable, enableArgs(x, { productId: p2.id }));
  expect(kept.notice).toContain('could not be revoked');
  expect(kept.notice).toContain('Agents');
  expect((await x.stored()).tokenId).toBeDefined();
  expect(x.standin.tokens.find((t) => t.token === hand2)!.revokedAt).toBeNull();
});

/* ---- unlink ---- */

test('unlinking revokes the token in what changed?, then drops the link', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  const token = unseal((await w.stored()).credential, w.projectId);
  let linkedWhenRevoked: boolean | null = null;
  const original = w.standin.handle;
  w.standin.handle = async (request: Request) => {
    const peek = request.clone();
    const body = await peek.json().catch(() => ({}));
    if (body.command === 'token.revoke') linkedWhenRevoked = !!(await w.stored());
    return original(request);
  };
  const result = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result).toEqual({ revoked: true, notice: null });
  expect(linkedWhenRevoked).toBe(true);
  // A link Enable made knows its workspace, so nothing asks what changed? to list every product first (KOB-68).
  expect(commands(w.standin)).toEqual(['product.enable', 'token.revoke']);
  expect(w.standin.calls.at(-1)).toMatchObject({ command: 'token.revoke', args: { workspaceId: w.personal, token } });
  expect(w.standin.liveTokens()).toEqual([]);
  expect(await w.stored()).toBeUndefined();
  expect((await w.status()).linked).toBe(false);
  // The assertion for that revoke was Asha's too.
  expect(w.standin.calls.at(-1)!.identity).toMatchObject({ sub: PEOPLE.asha.sub });
  // Nothing linked, nothing to do.
  const again = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(again).toEqual({ revoked: false, notice: null });
  expect(commands(w.standin).filter((c) => c === 'token.revoke')).toHaveLength(1);
});

test('a link made by hand is revoked the same way, found by its product', async () => {
  const w = await world();
  const product = w.standin.addProduct(w.personal, 'Cube Arena', 'cube-arena');
  const hand = `wc_${'ef'.repeat(32)}`;
  w.standin.tokens.push({ id: 'tok_hand', workspaceId: w.personal, productId: product.id, token: hand, name: 'By hand', revokedAt: null });
  await w.asha.action(api.whatChanged.link, { projectId: w.projectId, origin: CHANGES, productId: product.id, token: hand });
  const result = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result).toEqual({ revoked: true, notice: null });
  expect(commands(w.standin)).toEqual(['products.list', 'token.revoke']);
  expect(w.standin.tokens[0].revokedAt).not.toBeNull();
  expect(await w.stored()).toBeUndefined();
});

test('a token already revoked in what changed? is as good as revoked', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  w.standin.tokens[0].revokedAt = Date.now();
  expect(await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId })).toEqual({ revoked: true, notice: null });
  expect(await w.stored()).toBeUndefined();
});

const NOT_REVOKED: [string, (w: World) => Promise<void> | void][] = [
  ['what changed? is down', (w) => void (w.standin.override = () => 'drop')],
  ['what changed? answers 500', (w) => void (w.standin.override = () => Response.json({ ok: false, error: { code: 'internal', message: CANARY } }, { status: 500 }))],
  ['what changed? answers something else', (w) => void (w.standin.override = () => new Response('<html>no</html>', { status: 502 }))],
  ['WorkOS is down', (w) => void (w.workos.fail = 500)],
  ['the email is not verified', (w) => void w.workos.person(PEOPLE.asha.sub, { email: PEOPLE.asha.email, email_verified: false })],
  ['Enable releases is off on this server', () => enableEnv({ WHAT_CHANGED_SECRET: undefined })],
];
test.each(NOT_REVOKED)('%s: the link is still dropped, and the person is told the token could not be revoked and what to do', async (_name, break_) => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  await break_(w);
  const calls = w.standin.calls.length;
  const result = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result.revoked).toBe(false);
  expect(result.notice).toContain('could not be revoked');
  expect(result.notice).toContain('Agents');
  expect(result.notice).not.toContain(CANARY);
  expect(await w.stored()).toBeUndefined();
  expect((await w.status()).linked).toBe(false);
  // The token is still live in what changed?, which is what the notice is about.
  expect(w.standin.liveTokens()).toHaveLength(1);
  expect(w.standin.calls.length).toBeGreaterThanOrEqual(calls);
});

test('a person who owned the workspace and no longer does can still unlink', async () => {
  const w = await world();
  w.standin.addWorkspace('ws_shared', 'Shared studio', [PEOPLE.asha.sub]);
  await w.asha.action(api.whatChanged.enable, enableArgs(w, { workspaceId: 'ws_shared' }));
  expect(await w.stored()).toMatchObject({ workspaceId: 'ws_shared' });
  w.standin.workspaces.get('ws_shared')!.owners.clear();
  const result = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result.revoked).toBe(false);
  expect(result.notice).toContain('could not be revoked');
  expect(await w.stored()).toBeUndefined();
  expect(w.standin.liveTokens()).toHaveLength(1);
});

test('what changed? timing out on the revoke still drops the link', async () => {
  let slow = false;
  const w = await world({
    fetch: (request) => {
      if (slow && new URL(request.url).origin === CHANGES) throw new DOMException('The operation timed out', 'TimeoutError');
    },
  });
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  slow = true;
  const result = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result.revoked).toBe(false);
  expect(await w.stored()).toBeUndefined();
});

test('another admin who does not own the workspace can still unlink, and is told the token stays valid', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  const result = await w.bea.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result.revoked).toBe(false);
  expect(result.notice).toContain('could not be revoked');
  // It was asked as Bea, who is no owner there, and what changed? refused.
  expect(w.standin.calls.at(-1)).toMatchObject({ command: 'token.revoke', status: 403 });
  expect(w.standin.calls.at(-1)!.identity).toMatchObject({ sub: PEOPLE.bea.sub });
  expect(await w.stored()).toBeUndefined();
  expect(w.standin.liveTokens()).toHaveLength(1);
});

test('a link to another what changed? is never sent an assertion; it is dropped and the person told', async () => {
  vi.stubEnv('WHAT_CHANGED_ORIGINS', 'https://changes.example.com');
  const w = await world();
  const elsewhere = createElsewhere();
  vi.stubGlobal('fetch', routedFetch({ workos: w.workos, whatChanged: w.standin, other: elsewhere.handle }));
  await w.asha.action(api.whatChanged.link, { projectId: w.projectId, origin: 'https://changes.example.com', productId: 'tool-product', token: 'their-token' });
  expect(await w.stored()).toMatchObject({ origin: 'https://changes.example.com' });
  const result = await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId });
  expect(result.revoked).toBe(false);
  expect(result.notice).toContain('could not be revoked');
  expect(elsewhere.paths).toEqual(['/api/integration/krnl']);
  expect(w.standin.calls).toEqual([]);
  expect(await w.stored()).toBeUndefined();
});

/** A second what changed?, as a manual link to it sees it. It must never be sent an assertion. */
function createElsewhere() {
  const paths: string[] = [];
  return {
    paths,
    handle: async (request: Request) => {
      paths.push(new URL(request.url).pathname);
      expect(request.headers.get('authorization')).toBe('Bearer their-token');
      return Response.json({ ok: true, data: { products: [{ id: 'tool-product' }] } });
    },
  };
}

test('unlinking needs the same rights as linking, and asks nobody anything without them', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  const calls = w.fetch.mock.calls.length;
  for (const person of [w.eli, w.vic, w.ben, w.nia]) await expect(person.action(api.whatChanged.unlink, { projectId: w.projectId })).rejects.toThrow();
  expect(w.fetch.mock.calls.length).toBe(calls);
  expect(await w.stored()).toBeDefined();
});

/* ---- several products (KOB-43) ---- */

/** The calls a linked product's token made, as what changed? saw them: which token, which command, which product. */
const productCalls = (s: Standin) =>
  s.calls.filter((c) => c.path === '/api/integration/krnl').map((c) => ({ token: (c.authorization ?? '').replace(/^Bearer /, ''), command: c.command, productId: (c.args as { productId?: string } | undefined)?.productId }));

test('a project links two products, each with its own token, a capture goes to the one chosen, and unlinking one revokes only its token', async () => {
  const w = await world();
  const meter = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  const bubble = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }));
  expect(meter.productId).not.toBe(bubble.productId);
  // Both kept, in the order they were linked, each with its own sealed token and name.
  const [a, b] = await w.links();
  expect([a.productId, b.productId]).toEqual([meter.productId, bubble.productId]);
  const tokenOf = { [meter.productId]: unseal(a.credential, w.projectId), [bubble.productId]: unseal(b.credential, w.projectId) };
  expect(tokenOf[meter.productId]).not.toBe(tokenOf[bubble.productId]);
  expect(w.standin.liveTokens().map((t) => t.token).sort()).toEqual(Object.values(tokenOf).sort());
  expect((await w.status()).products).toEqual([
    { productId: meter.productId, origin: CHANGES, name: 'Usage Meter', slug: 'usage-meter' },
    { productId: bubble.productId, origin: CHANGES, name: 'ClipBubble', slug: 'clipbubble' },
  ]);
  // Each new product was named as asked, and enabling the second left the first alone.
  expect(w.standin.products.map((p) => [p.name, p.krnlProject?.id])).toEqual([['Usage Meter', w.projectId], ['ClipBubble', w.projectId]]);

  // Reads and captures go to the product they name, with that product's token. Naming none is refused now there are two.
  for (const product of [meter, bubble]) {
    const read = await w.eli.action(api.whatChanged.command, { projectId: w.projectId, productId: product.productId, command: 'workspace.get', args: {} });
    expect((read.data as { products: { id: string }[] }).products[0].id).toBe(product.productId);
  }
  await expect(w.eli.action(api.whatChanged.command, { projectId: w.projectId, command: 'workspace.get', args: {} })).rejects.toThrow(/Choose which product/);
  await expect(w.eli.action(api.whatChanged.command, { projectId: w.projectId, productId: 'prod_elsewhere', command: 'workspace.get', args: {} })).rejects.toThrow(/not linked to this project/);
  // A command cannot name a product other than the one it is sent to.
  await expect(w.eli.action(api.whatChanged.command, { projectId: w.projectId, productId: meter.productId, command: 'workspace.get', args: { productId: bubble.productId } })).rejects.toThrow();
  const done = async (title: string) => (await w.asha.mutation(api.issues.create, { projectId: w.projectId, title, status: 'done' })).id;
  const [one, two] = [await done('Meter shows tokens'), await done('Bubble pastes images')];
  const before = w.standin.calls.length;
  expect((await w.eli.action(api.whatChanged.captureIssue, { projectId: w.projectId, issueId: one, productId: meter.productId })).ok).toBe(true);
  expect((await w.eli.action(api.whatChanged.captureIssue, { projectId: w.projectId, issueId: two, productId: bubble.productId })).ok).toBe(true);
  await expect(w.eli.action(api.whatChanged.captureIssue, { projectId: w.projectId, issueId: one })).rejects.toThrow(/Choose which product/);
  w.standin.calls.splice(0, before);
  expect(productCalls(w.standin)).toEqual([
    { token: tokenOf[meter.productId], command: 'entry.create', productId: meter.productId },
    { token: tokenOf[bubble.productId], command: 'entry.create', productId: bubble.productId },
  ]);

  // Enabling one again replaces only its token.
  const again = await w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: meter.productId, slug: undefined }));
  expect(again).toMatchObject({ productId: meter.productId, notice: null });
  const renewed = unseal((await w.links())[0].credential, w.projectId);
  expect(w.standin.liveTokens().map((t) => t.token).sort()).toEqual([renewed, tokenOf[bubble.productId]].sort());
  expect((await w.links()).map((l) => l.productId)).toEqual([meter.productId, bubble.productId]);

  // Unlinking one revokes its token and keeps the other link, which still works.
  expect(await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId, productId: meter.productId })).toEqual({ revoked: true, notice: null });
  expect(w.standin.calls.at(-1)).toMatchObject({ command: 'token.revoke', args: { token: renewed } });
  expect(w.standin.liveTokens().map((t) => t.token)).toEqual([tokenOf[bubble.productId]]);
  expect((await w.links()).map((l) => l.productId)).toEqual([bubble.productId]);
  expect((await w.eli.action(api.whatChanged.command, { projectId: w.projectId, productId: bubble.productId, command: 'workspace.get', args: {} })).ok).toBe(true);
  await expect(w.eli.action(api.whatChanged.command, { projectId: w.projectId, productId: meter.productId, command: 'workspace.get', args: {} })).rejects.toThrow(/not linked/);
  // With one left, a request that names none means it, as before.
  expect((await w.eli.action(api.whatChanged.command, { projectId: w.projectId, command: 'workspace.get', args: {} })).ok).toBe(true);
});

test('unlinking needs a product named when there are several, and leaves every link alone when none is', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }));
  const calls = w.standin.calls.length;
  await expect(w.asha.action(api.whatChanged.unlink, { projectId: w.projectId })).rejects.toThrow(/Choose which product/);
  expect(await w.links()).toHaveLength(2);
  expect(w.standin.liveTokens()).toHaveLength(2);
  expect(w.standin.calls.length).toBe(calls);
});

test('a link saved before a project could hold several keeps working with no step by hand, and another can be added beside it', async () => {
  const w = await world();
  // The old shape: one object, made by hand, with no name.
  const product = w.standin.addProduct(w.personal, 'Update pls', 'update-pls');
  const hand = `wc_${'12'.repeat(32)}`;
  w.standin.tokens.push({ id: 'tok_hand', workspaceId: w.personal, productId: product.id, token: hand, name: 'By hand', revokedAt: null });
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChanged: { origin: CHANGES, productId: product.id, credential: seal(hand, w.projectId) } }));
  expect((await w.status()).products).toEqual([{ productId: product.id, origin: CHANGES, name: null, slug: null }]);

  // It is read and written to as it was, naming no product, and opening it keeps its name for the switcher.
  const read = await w.eli.action(api.whatChanged.command, { projectId: w.projectId, command: 'workspace.get', args: {} });
  expect((read.data as { products: { id: string }[] }).products[0].id).toBe(product.id);
  expect((await w.status()).products).toEqual([{ productId: product.id, origin: CHANGES, name: 'Update pls', slug: 'update-pls' }]);
  const issue = await w.asha.mutation(api.issues.create, { projectId: w.projectId, title: 'Shorter prompts', status: 'done' });
  expect((await w.eli.action(api.whatChanged.captureIssue, { projectId: w.projectId, issueId: issue.id })).ok).toBe(true);
  expect(productCalls(w.standin).at(-1)).toEqual({ token: hand, command: 'entry.create', productId: product.id });

  // Adding a product keeps the old link first, with its token, beside the new one.
  const meter = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  const links = await w.links();
  expect(links.map((l) => [l.productId, l.name])).toEqual([[product.id, 'Update pls'], [meter.productId, 'Usage Meter']]);
  expect(unseal(links[0].credential, w.projectId)).toBe(hand);
  expect(w.standin.tokens.find((t) => t.token === hand)!.revokedAt).toBeNull();
  // And it unlinks by itself, its token revoked and the new one left.
  expect(await w.asha.action(api.whatChanged.unlink, { projectId: w.projectId, productId: product.id })).toEqual({ revoked: true, notice: null });
  expect((await w.links()).map((l) => l.productId)).toEqual([meter.productId]);
  expect(w.standin.liveTokens()).toHaveLength(1);
});

test('a product linked by hand is added beside the others, and linking it again replaces only its token', async () => {
  const w = await world();
  const meter = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  const product = w.standin.addProduct(w.personal, 'Permit', 'permit');
  const [first, second] = [`wc_${'34'.repeat(32)}`, `wc_${'56'.repeat(32)}`];
  for (const [i, token] of [first, second].entries()) w.standin.tokens.push({ id: `tok_hand${i}`, workspaceId: w.personal, productId: product.id, token, name: 'By hand', revokedAt: null });
  await w.asha.action(api.whatChanged.link, { projectId: w.projectId, origin: CHANGES, productId: product.id, token: first });
  expect((await w.links()).map((l) => [l.productId, l.name, l.slug])).toEqual([[meter.productId, 'Usage Meter', 'usage-meter'], [product.id, 'Permit', 'permit']]);
  await w.asha.action(api.whatChanged.link, { projectId: w.projectId, origin: CHANGES, productId: product.id, token: second });
  const links = await w.links();
  expect(links.map((l) => l.productId)).toEqual([meter.productId, product.id]);
  expect(unseal(links[1].credential, w.projectId)).toBe(second);
});

/** Holds what changed?'s answer to the first `command`, after it has acted on it, until `go` is called. */
/** Holds what changed?'s answer to `command` after it has done it, until `go` is called. `instead` answers in its
 *  place, or throws to lose the answer as a dropped connection would. */
function holdAnswer(w: World, command: string, instead?: () => Response) {
  let reachedIt!: () => void;
  let go!: () => void;
  const reached = new Promise<void>((resolve) => (reachedIt = resolve));
  const released = new Promise<void>((resolve) => (go = resolve));
  const handle = w.standin.handle;
  let held = false;
  w.standin.handle = async (request: Request) => {
    const response = await handle(request);
    if (!held && w.standin.calls.at(-1)?.command === command) {
      held = true;
      reachedIt();
      await released;
      if (instead) return instead();
    }
    return response;
  };
  return { reached, go };
}
const lease = async (w: World) => (await w.t.run((ctx) => ctx.db.get('projects', w.projectId)))!.whatChangedLease;
const tokenOf = async (w: World, productId: string) => unseal((await w.links()).find((l) => l.productId === productId)!.credential, w.projectId);

test('one change to a project’s products goes at a time: the next is refused before what changed? is asked, then goes ahead', async () => {
  const w = await world();
  const a = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  // Enabling Usage Meter again: what changed? has made the new token, and its answer is on the way.
  const hold = holdAnswer(w, 'product.enable');
  const again = w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: a.productId }));
  await hold.reached;
  const asked = w.standin.calls.length;
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w, { productId: a.productId }))).rejects.toThrow(/still going/);
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }))).rejects.toThrow(/still going/);
  await expect(w.asha.action(api.whatChanged.unlink, { projectId: w.projectId, productId: a.productId })).rejects.toThrow(/still going/);
  await expect(w.asha.action(api.whatChanged.link, { projectId: w.projectId, origin: CHANGES, productId: a.productId, token: 'wc_typed' })).rejects.toThrow(/still going/);
  expect(w.standin.calls.length).toBe(asked);
  hold.go();
  await again;
  // The link holds the token what changed? made last, and it is the one live.
  expect(w.standin.liveTokens().map((t) => t.token)).toEqual([await tokenOf(w, a.productId)]);
  expect(await lease(w)).toBeUndefined();
  const b = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }));
  expect((await w.links()).map((l) => l.productId)).toEqual([a.productId, b.productId]);
  expect(w.standin.liveTokens()).toHaveLength(2);
});

test('an unlink going on keeps the product from being enabled again until it is done, so no live token is left unheld', async () => {
  const w = await world();
  const a = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  const hold = holdAnswer(w, 'token.revoke');
  const unlinking = w.asha.action(api.whatChanged.unlink, { projectId: w.projectId, productId: a.productId });
  await hold.reached;
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w, { productId: a.productId }))).rejects.toThrow(/still going/);
  hold.go();
  expect(await unlinking).toEqual({ revoked: true, notice: null });
  expect(await w.links()).toEqual([]);
  expect(w.standin.liveTokens()).toEqual([]);
  // Then it can be enabled again, with a new token that the link holds.
  await w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: a.productId }));
  expect(w.standin.liveTokens().map((t) => t.token)).toEqual([await tokenOf(w, a.productId)]);
});

test('a product being added counts towards the limit before what changed? is asked to make another', async () => {
  const w = await world();
  const seeded = Array.from({ length: MAX_PRODUCTS - 1 }, (_, i) => ({ origin: CHANGES, productId: `prod_seed_${i}`, credential: seal('wc_seed', w.projectId) }));
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChanged: seeded }));
  const hold = holdAnswer(w, 'product.enable');
  const twentieth = w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  await hold.reached;
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }))).rejects.toThrow(/still going/);
  hold.go();
  await twentieth;
  await expect(w.bea.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }))).rejects.toThrow(/at most 20/);
  expect(commands(w.standin).filter((c) => c === 'product.enable')).toHaveLength(1);
  expect(w.standin.products).toHaveLength(1);
  expect(await w.links()).toHaveLength(MAX_PRODUCTS);
});

test('a change left behind frees the project after a while, and one whose turn was taken saves nothing and revokes its token', async () => {
  const w = await world();
  // A change whose function was stopped never gave the project back. Once its time is up, the next goes ahead.
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'stopped', until: Date.now() - 1 } }));
  const a = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  expect(await lease(w)).toBeUndefined();
  // This one runs so long that its time is up and another change takes the project before it saves.
  const hold = holdAnswer(w, 'product.enable');
  const slow = w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: a.productId }));
  await hold.reached;
  const made = w.standin.tokens.at(-1)!;
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'newer', until: Date.now() + 60_000 } }));
  hold.go();
  await expect(slow).rejects.toThrow(/still going/);
  expect(made.revokedAt).toBeTruthy();
  expect(await tokenOf(w, a.productId)).not.toBe(made.token);
  // It did not give back the newer change's turn either.
  expect((await lease(w))?.id).toBe('newer');
});

/** Holds requests to WorkOS: pass `before` to world(), then `hold()` holds the next one until `go` is called. */
function workosGate() {
  let armed: { reach: () => void; released: Promise<void> } | null = null;
  return {
    before: async (request: Request) => {
      if (!armed || new URL(request.url).origin !== 'https://api.workos.com') return;
      const { reach, released } = armed;
      armed = null;
      reach();
      await released;
    },
    hold() {
      let go!: () => void;
      const released = new Promise<void>((resolve) => (go = resolve));
      const reached = new Promise<void>((reach) => (armed = { reach, released }));
      return { reached, go };
    },
  };
}
const demote = (w: World, sub: string) => w.asha.mutation(api.members.setRole, { memberId: w.memberOf[sub], role: 'member' });

test('an admin made a member while WorkOS answers changes nothing in what changed?, and the product keeps its working token', async () => {
  const gate = workosGate();
  const w = await world({ fetch: gate.before });
  const mine = enableArgs(w, { workspaceId: w.standin.personalId(PEOPLE.bea.email) });
  const a = await w.bea.action(api.whatChanged.enable, { ...mine, slug: 'usage-meter', name: 'Usage Meter' });
  const token = await tokenOf(w, a.productId);
  // Enabling again and then unlinking: each time Bea stops being an admin while WorkOS is asked about her.
  for (const start of [
    () => w.bea.action(api.whatChanged.enable, { ...mine, slug: undefined, productId: a.productId }),
    () => w.bea.action(api.whatChanged.unlink, { projectId: w.projectId, productId: a.productId }),
  ]) {
    await w.asha.mutation(api.members.setRole, { memberId: w.memberOf[PEOPLE.bea.sub], role: 'admin' });
    const hold = gate.hold();
    const going = start();
    await hold.reached;
    await demote(w, PEOPLE.bea.sub);
    hold.go();
    expect((await refusal(going)).code).toBe('forbidden');
    expect(commands(w.standin)).toEqual(['product.enable']);
    expect(await tokenOf(w, a.productId)).toBe(token);
    expect(w.standin.liveTokens().map((t) => t.token)).toEqual([token]);
    expect(await lease(w)).toBeUndefined();
  }
});

test('once what changed? has been asked, what it did is kept, even if the admin was made a member meanwhile', async () => {
  const w = await world();
  const mine = enableArgs(w, { workspaceId: w.standin.personalId(PEOPLE.bea.email) });
  const a = await w.bea.action(api.whatChanged.enable, { ...mine, slug: 'usage-meter', name: 'Usage Meter' });
  const hold = holdAnswer(w, 'product.enable');
  const again = w.bea.action(api.whatChanged.enable, { ...mine, slug: undefined, productId: a.productId });
  await hold.reached;
  await demote(w, PEOPLE.bea.sub);
  hold.go();
  await again;
  // The token what changed? made in place of the old one is the one saved, and the one live.
  expect(w.standin.liveTokens().map((t) => t.token)).toEqual([await tokenOf(w, a.productId)]);
});

test('a save that changed nothing in what changed? checks the person’s rights in the write itself, as a self-hosted link does', async () => {
  const w = await world();
  const bea = w.memberOf[PEOPLE.bea.sub];
  const put = { origin: CHANGES, productId: 'prod_typed', credential: seal('wc_typed', w.projectId) };
  const save = (changedThere: boolean) => w.bea.mutation(internal.whatChanged.save, { projectId: w.projectId, lease: 'mine', changedThere, put });
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'mine', until: Date.now() + 60_000 } }));
  // Bea holds the lease, but is made a member, then a guest, then removed before her link is written.
  for (const lose of [
    () => w.asha.mutation(api.members.setRole, { memberId: bea, role: 'member' }),
    () => w.asha.mutation(api.members.setRole, { memberId: bea, role: 'guest' }),
    () => w.asha.mutation(api.members.remove, { memberId: bea }),
  ]) {
    await w.asha.mutation(api.members.setRole, { memberId: bea, role: 'admin' }).catch(() => undefined);
    await lose();
    await expect(save(false)).rejects.toThrow();
    expect(await w.links()).toEqual([]);
  }
  // A save after what changed? made or revoked a token keeps that, whoever the person is now.
  await save(true);
  expect((await w.links()).map((l) => l.productId)).toEqual(['prod_typed']);
});

const LOST: [string, () => Response][] = [
  ['the connection drops', () => { throw new TypeError('fetch failed'); }],
  ['the answer is cut off', () => new Response('{"ok":true,"data":{"rev', { status: 200 })],
  ['the answer is not one KRNL OS reads', () => Response.json({ ok: true, data: { revoked: 'yes' } })],
  ['what changed? fails part way', () => Response.json({ ok: false, error: { code: 'internal', message: CANARY } }, { status: 500 })],
];
test.each(LOST)('%s after the token is revoked, while the admin is made a member: the link still goes, so it never holds a dead token', async (_name, instead) => {
  const w = await world();
  const mine = enableArgs(w, { workspaceId: w.standin.personalId(PEOPLE.bea.email) });
  const a = await w.bea.action(api.whatChanged.enable, { ...mine, slug: 'usage-meter', name: 'Usage Meter' });
  const hold = holdAnswer(w, 'token.revoke', instead);
  const going = w.bea.action(api.whatChanged.unlink, { projectId: w.projectId, productId: a.productId });
  await hold.reached;
  await demote(w, PEOPLE.bea.sub);
  hold.go();
  const result = await going;
  expect(result.revoked).toBe(false);
  expect(result.notice).toContain('could not be revoked');
  expect(result.notice).not.toContain(CANARY);
  expect(w.standin.liveTokens()).toEqual([]);
  expect(await w.links()).toEqual([]);
  expect(await lease(w)).toBeUndefined();
});

test('a revoke what changed? clearly refused leaves a working link alone once the person is no longer an admin', async () => {
  const w = await world();
  const mine = enableArgs(w, { workspaceId: w.standin.personalId(PEOPLE.bea.email) });
  const a = await w.bea.action(api.whatChanged.enable, { ...mine, slug: 'usage-meter', name: 'Usage Meter' });
  const token = await tokenOf(w, a.productId);
  w.standin.override = (call) => {
    if (call.command !== 'token.revoke') return undefined;
    return Response.json({ ok: false, error: { code: 'forbidden', message: 'not an owner' } }, { status: 403 });
  };
  const hold = holdAnswer(w, 'token.revoke');
  const going = w.bea.action(api.whatChanged.unlink, { projectId: w.projectId, productId: a.productId });
  await hold.reached;
  await demote(w, PEOPLE.bea.sub);
  hold.go();
  expect((await refusal(going)).code).toBe('forbidden');
  expect(await tokenOf(w, a.productId)).toBe(token);
  expect(w.standin.liveTokens().map((t) => t.token)).toEqual([token]);
  expect(await lease(w)).toBeUndefined();
});

test('a change whose turn was taken while WorkOS answered stops before what changed? is asked, and the newer change keeps its token', async () => {
  const gate = workosGate();
  const w = await world({ fetch: gate.before });
  const a = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
  const token = await tokenOf(w, a.productId);
  for (const [why, taken] of [
    ['its time ran out and another took the project', { id: 'newer', until: Date.now() + 60_000 }],
    ['too little of its time is left for what comes next', null],
  ] as const) {
    await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: undefined }));
    const hold = gate.hold();
    const slow = w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: a.productId }));
    await hold.reached;
    const held = (await lease(w))!;
    await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: taken ?? { id: held.id, until: Date.now() + 1_000 } }));
    hold.go();
    expect((await refusal(slow)).code, why).toBe('conflict');
    expect(commands(w.standin), why).toEqual(['product.enable']);
    expect(w.standin.liveTokens().map((t) => t.token), why).toEqual([token]);
    expect(await tokenOf(w, a.productId), why).toBe(token);
    // The newer change still holds the project; a change that only ran short gave it back.
    expect(await lease(w), why).toEqual(taken ?? undefined);
  }
});

test('a lease that cannot be given back does not turn a saved change into a failure, and runs out instead', async () => {
  const w = await world();
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
  try {
    // Postgres refuses only the write that gives the lease back.
    await sql.unsafe(`create function ${w.t.schema}.keep_lease() returns trigger language plpgsql as $$ begin
      if new.tbl = 'projects' and old.doc ? 'whatChangedLease' and not (new.doc ? 'whatChangedLease') then
        raise exception 'the lease cannot be given back';
      end if;
      return new;
    end $$`);
    await sql.unsafe(`create trigger keep_lease before update on ${w.t.schema}.documents for each row execute function ${w.t.schema}.keep_lease()`);
    const a = await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'usage-meter', name: 'Usage Meter' }));
    expect(console.error).toHaveBeenCalledWith('[whatChanged] lease', expect.anything());
    expect(w.standin.liveTokens().map((t) => t.token)).toEqual([await tokenOf(w, a.productId)]);
    await expect(w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }))).rejects.toThrow(/still going/);
    await sql.unsafe(`drop trigger keep_lease on ${w.t.schema}.documents`);
    await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'run out', until: Date.now() - 1 } }));
    await w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'clipbubble', name: 'ClipBubble' }));
    expect(await w.links()).toHaveLength(2);
  } finally {
    await sql.end();
  }
});

test(`a project links at most ${MAX_PRODUCTS} products, and the next is refused before what changed? is asked`, async () => {
  const w = await world();
  const full = Array.from({ length: MAX_PRODUCTS }, (_, i) => ({ origin: CHANGES, productId: `prod_${i}`, credential: seal(`wc_${'78'.repeat(32)}`, w.projectId), name: `Tool ${i}`, slug: `tool-${i}` }));
  await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChanged: full }));
  const said = await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w, { slug: 'one-more', name: 'One more' })));
  expect(said.message).toMatch(/at most 20 products/);
  expect(w.standin.calls).toEqual([]);
  // One it links already can still be enabled again: it takes no new place.
  w.standin.addProduct(w.personal, 'Tool 0', 'tool-0');
  w.standin.products[0].id = 'prod_0';
  await w.asha.action(api.whatChanged.enable, enableArgs(w, { productId: 'prod_0', slug: undefined }));
  expect(await w.links()).toHaveLength(MAX_PRODUCTS);
});

/* ---- limits ---- */

test('a person who keeps asking is slowed down before WorkOS or what changed? are asked again', async () => {
  const w = await world();
  let refused = 0;
  for (let i = 0; i < 40; i++) {
    try {
      await w.asha.action(api.whatChanged.products, { projectId: w.projectId });
    } catch (e) {
      expect((e as ConvexError<{ code: string }>).data.code).toBe('rate_limited');
      refused++;
    }
  }
  expect(refused).toBeGreaterThan(0);
  expect(w.standin.calls.length).toBe(40 - refused);
  expect(w.workos.calls.length).toBe(40 - refused);
  // Someone else is not held up by it.
  await w.bea.action(api.whatChanged.products, { projectId: w.projectId });
});

/* ---- agents (KOB-142) ---- */

/** An agent on a device key of `who`, calling the agent API as an MCP client does. A member's key is made while they
 *  are briefly an admin, as only owners and admins make keys. */
async function agentOf(w: World, who: typeof w.asha, sub: string, agent: string) {
  const id = w.memberOf[sub];
  if (id) await w.t.run((ctx: any) => ctx.db.patch('members', id, { role: 'admin' }));
  const { key } = await who.mutation(api.keys.create, { workspaceId: w.workspaceId, label: agent });
  if (id) await w.t.run((ctx: any) => ctx.db.patch('members', id, { role: 'member' }));
  const call = async (action: string, args: object = {}) =>
    (await (
      await w.t.fetch('/api/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, action, args }),
      })
    ).json()) as { result?: any; error?: { code: string; message: string } };
  await call('checkin');
  return call;
}

test('an agent enables releases as its device owner and captures a finished issue as itself, never above editor (KOB-142)', async () => {
  const w = await world();
  const codex = await agentOf(w, w.asha, PEOPLE.asha.sub, 'codex@mac');
  expect((await codex('release_status', { project: 'Cube Arena' })).result).toEqual({ products: [], role: 'editor', canManage: true, canEnable: true });

  // What changed? is asked in Asha's name, as WorkOS knows her: never the agent's.
  const listed = (await codex('release_products', { project: 'Cube Arena' })).result;
  expect(listed.map((x: any) => x.id)).toEqual([w.personal]);
  expect(w.standin.calls.at(-1)!.identity).toMatchObject({ sub: PEOPLE.asha.sub, email: PEOPLE.asha.email });
  const made = (await codex('release_enable', { project: 'Cube Arena', workspace: w.personal, slug: 'cube-arena' })).result;
  expect(made).toEqual({ product: expect.any(String), slug: 'cube-arena', url: `${CHANGES}/cube-arena` });
  expect(w.standin.calls.at(-1)).toMatchObject({ command: 'product.enable', identity: { sub: PEOPLE.asha.sub } });
  // The token is sealed in the link, as when Asha enables it herself, and the agent never sees it.
  const [token] = w.standin.liveTokens();
  expect(unseal((await w.stored()).credential, w.projectId)).toBe(token.token);
  expect(await w.status()).toMatchObject({ products: [{ productId: made.product, slug: 'cube-arena' }] });
  const status = await codex('release_status', { project: 'Cube Arena' });
  expect(status.result.products).toEqual([{ id: made.product, name: 'Cube Arena', slug: 'cube-arena', url: `${CHANGES}/cube-arena` }]);
  expect(JSON.stringify(status)).not.toContain(token.token);

  // Eli's agent captures a finished issue through the link as itself, at most an editor; enabling is not its to do.
  const claude = await agentOf(w, w.eli, PEOPLE.eli.sub, 'claude@pad');
  expect((await claude('release_status', { project: 'Cube Arena' })).result).toMatchObject({ role: 'editor', canManage: false, canEnable: false });
  expect((await claude('release_enable', { project: 'Cube Arena', workspace: w.personal })).error?.message).toBe('Only an owner or admin can link a product');
  expect((await claude('release_unlink', { project: 'Cube Arena' })).error?.message).toBe('Only an owner or admin can link a product');
  const open = await w.asha.mutation(api.issues.create, { projectId: w.projectId, title: 'Not finished' });
  const issue = await w.asha.mutation(api.issues.create, { projectId: w.projectId, title: 'Arena shows the score', status: 'done' });
  expect((await claude('release_capture', { issue: open.id })).error?.message).toMatch(/Complete the issue/);
  const before = w.standin.calls.length;
  expect((await claude('release_capture', { issue: issue.id, product: 'cube-arena' })).error).toBeUndefined();
  const sent = w.standin.calls.slice(before).find((c) => c.command === 'entry.create')!;
  expect(sent).toMatchObject({ authorization: `Bearer ${token.token}`, args: { title: 'Arena shows the score', sources: [{ type: 'krnl', id: `issue:${issue.id}` }] } });
  expect(sent.maxRole).toBe('editor');
  expect(sent.actor).toMatchObject({ name: 'claude@pad' });
  expect((await claude('release_drafts', { project: 'Cube Arena' })).result).toEqual({ changes: [], releases: [] });
  expect((await claude('release_drafts', { project: 'Cube Arena', product: 'elsewhere' })).error?.message).toMatch(/not linked to this project/);

  // In a run nothing is decided, even by the owner's agent; reading still works.
  const agentId = (await w.asha.query(api.members.list, { workspaceId: w.workspaceId })).find((m) => m.member.name === 'codex@mac')!.member._id;
  const runId = await w.asha.action(api.runs.start, { agentId, prompt: 'Tidy up' });
  const claimed = (await codex('run_claim', { id: runId, device: 'mac', runner: 'r1', hold: true, levels: true })).result;
  const inRun = async (action: string, args: object) =>
    (await (await w.t.fetch('/api/agent', { method: 'POST', headers: { authorization: `Bearer ${claimed.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ action, args }) })).json()) as { result?: any; error?: { message: string } };
  const calls = w.standin.calls.length;
  expect((await inRun('release_unlink', { project: 'Cube Arena' })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect((await inRun('release_enable', { project: 'Cube Arena', workspace: w.personal })).error?.message).toBe(DECIDE_IN_A_RUN);
  expect(w.standin.calls.length).toBe(calls);
  expect((await inRun('release_status', { project: 'Cube Arena' })).result).toMatchObject({ canManage: false });

  expect((await codex('release_unlink', { project: 'Cube Arena', product: 'Cube Arena' })).result).toEqual({ revoked: true, notice: null });
  expect(w.standin.liveTokens()).toEqual([]);
  expect(await w.stored()).toBeUndefined();
});

test('an agent chooses what a repository sends to a linked product as its device owner, never in a run (KOB-142)', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  const addedBy = w.memberOf[PEOPLE.bea.sub];
  await w.t.run((ctx: any) =>
    ctx.db.insert('githubRepos', { workspaceId: w.workspaceId, projectId: w.projectId, installationId: 7, repoId: 8, fullName: 'studio/arena', defaultBranch: 'main', private: true, automation: true, addedBy }),
  );
  const codex = await agentOf(w, w.asha, PEOPLE.asha.sub, 'codex@mac');
  expect((await codex('release_feeds', { project: 'Cube Arena' })).result).toEqual({ canManage: true, repos: [{ repo: 'studio/arena', branch: 'main', mode: 'off', waiting: 0, stopped: 0 }] });
  expect((await codex('release_feed_set', { project: 'Cube Arena', repo: 'studio/arena', mode: 'pulls' })).result).toEqual({ repo: 'studio/arena', mode: 'pulls' });
  expect((await codex('release_feed_set', { project: 'Cube Arena', repo: 'studio/arena', mode: 'all' })).error?.message).toMatch(/mode must be off, pulls or pushes/);
  expect((await codex('release_feed_retry', { project: 'Cube Arena', repo: 'studio/arena' })).result).toEqual({ repo: 'studio/arena', sent: 0 });
  expect((await codex('release_feeds', { project: 'Cube Arena', product: 'cube-arena' })).result.repos[0].mode).toBe('pulls');
  const claude = await agentOf(w, w.eli, PEOPLE.eli.sub, 'claude@pad');
  expect((await claude('release_feeds', { project: 'Cube Arena' })).result).toMatchObject({ canManage: false });
  expect((await claude('release_feed_set', { project: 'Cube Arena', repo: 'studio/arena', mode: 'off' })).error?.message).toBe('Only an owner or admin can choose what GitHub sends');
});

/* ---- An enable that does not settle (KOB-119) ---- */

const openEnables = async (w: World) => (await w.t.run((ctx) => ctx.db.get('projects', w.projectId)))!.whatChangedOpen ?? [];

/** what changed? does `command` and its answer goes missing (`after`), or the request never reaches it (`before`), as
 *  a cut connection would, the next `times` times. */
function cut(w: World, command: string, when: 'before' | 'after', times = 1) {
  const original = w.standin.handle;
  let left = times;
  w.standin.handle = async (request: Request) => {
    const body = await request.clone().json().catch(() => ({}));
    const hit = body.command === command && left > 0;
    if (hit) left--;
    if (hit && when === 'before') throw new TypeError('fetch failed');
    const response = await original(request);
    if (hit) throw new TypeError('fetch failed');
    return response;
  };
}

test('an enable whose answer is lost ends the token what changed? made for it, and saves no link', async () => {
  const w = await world();
  cut(w, 'product.enable', 'after');
  expect((await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)))).code).toBe('service_unreachable');
  // what changed? made a token KRNL OS never saw, and KRNL OS ended it by the enable's id.
  expect(w.standin.tokens).toHaveLength(1);
  expect(w.standin.liveTokens()).toEqual([]);
  expect(commands(w.standin)).toEqual(['product.enable', 'token.revoke']);
  expect(w.standin.calls.at(-1)).toMatchObject({ args: { workspaceId: w.personal, enableId: w.standin.tokens[0].enableId } });
  expect(w.standin.calls.at(-1)!.identity).toMatchObject({ sub: PEOPLE.asha.sub });
  expect(await w.links()).toEqual([]);
  expect(await openEnables(w)).toEqual([]);
  // Pressing Enable again works as ever.
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  expect(w.standin.liveTokens()).toHaveLength(1);
  expect(unseal((await w.stored()).credential, w.projectId)).toBe(w.standin.liveTokens()[0].token);
});

test('an enable that never reached what changed? is ended there too, so it cannot make a token if it arrives late', async () => {
  const w = await world();
  cut(w, 'product.enable', 'before');
  await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(w.standin.tokens).toEqual([]);
  const ended = w.standin.calls.at(-1)!.args as { enableId: string };
  expect(w.standin.ended.has(`${w.personal}:${ended.enableId}`)).toBe(true);
  expect(await openEnables(w)).toEqual([]);
});

test('a cleanup revoke that fails once is tried again, and the token ends revoked', async () => {
  const w = await world();
  const original = w.standin.handle;
  // The moment what changed? answers the enable, the change's time is up and another takes the project, so the link
  // cannot be kept; then the first revoke is cut off before it arrives.
  w.standin.handle = async (request: Request) => {
    const body = await request.clone().json().catch(() => ({}));
    const response = await original(request);
    if (body.command === 'product.enable')
      await w.t.run((ctx) => ctx.db.patch('projects', w.projectId, { whatChangedLease: { id: 'newer', until: Date.now() + 60_000 } }));
    return response;
  };
  cut(w, 'token.revoke', 'before');
  await expect(w.asha.action(api.whatChanged.enable, enableArgs(w))).rejects.toThrow(/still going/);
  expect(commands(w.standin)).toEqual(['product.enable', 'token.revoke']);
  expect(w.standin.tokens).toHaveLength(1);
  expect(w.standin.liveTokens()).toEqual([]);
  expect(await w.links()).toEqual([]);
  expect(await openEnables(w)).toEqual([]);
});

test('an enable nothing could end stays recorded, the project cannot be deleted for good, and a later try ends it', async () => {
  const w = await world();
  cut(w, 'product.enable', 'after');
  cut(w, 'token.revoke', 'before', 3);
  await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  expect(w.standin.liveTokens()).toHaveLength(1);
  const [open] = await openEnables(w);
  expect(open).toMatchObject({ origin: CHANGES, workspaceId: w.personal, subject: PEOPLE.asha.sub, tries: 0 });

  await w.asha.mutation(api.projects.update, { projectId: w.projectId, status: 'archived' });
  const remove = () => w.asha.mutation(api.deleteForever.remove, { target: { kind: 'project', id: w.projectId }, confirm: 'Cube Arena' });
  await expect(remove()).rejects.toThrow(/did not finish/);

  // Once the enable's lease is over, the try booked for then ends it, in Asha's name.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 3 * 60_000 + 10_000);
  await w.t.withEngine(() => runDueJobs());
  expect(w.standin.liveTokens()).toEqual([]);
  expect(w.standin.calls.at(-1)).toMatchObject({ command: 'token.revoke', args: { enableId: open.id }, identity: { sub: PEOPLE.asha.sub } });
  expect(await openEnables(w)).toEqual([]);
  vi.useRealTimers();
  await remove();
});

test('a later try that fails books the next, and keeps going until one works', async () => {
  const w = await world();
  cut(w, 'product.enable', 'after');
  cut(w, 'token.revoke', 'before', 6);
  await refusal(w.asha.action(api.whatChanged.enable, enableArgs(w)));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 3 * 60_000 + 10_000);
  await w.t.withEngine(() => runDueJobs());
  expect((await openEnables(w))[0].tries).toBe(1);
  expect(w.standin.liveTokens()).toHaveLength(1);
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1000);
  await w.t.withEngine(() => runDueJobs());
  expect(await openEnables(w)).toEqual([]);
  expect(w.standin.liveTokens()).toEqual([]);
  vi.useRealTimers();
});

test('a completed hosted enable replays after losing the caller reply and restarting the worker', async () => {
  const w = await world();
  const args = enableArgs(w, { operationId: 'hosted-enable-replay-0001' });
  await expect(w.asha.action(api.whatChanged.enable, args).then(() => {
    throw new Error('caller reply was lost');
  })).rejects.toThrow('caller reply was lost');

  const old = await w.stored();
  const credential = old.credential;
  const input = JSON.stringify({
    schema: w.t.schema,
    identity: { issuer: 'test', subject: PEOPLE.asha.sub, tokenIdentifier: 'test|' + PEOPLE.asha.sub },
    args,
  });
  // Run a fresh process against the same fixture database. There is no provider
  // in that process, so any attempted provider request is a test failure.
  const script = `
    import postgres from 'postgres';
    import { withEngineConfig, newRoot, runAction } from './server/engine/runtime.ts';
    import { moduleLoaders } from './server/modules.ts';
    const { schema, identity, args } = JSON.parse(process.argv[1]);
    const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres');
    globalThis.fetch = async () => { throw new Error('A replay made a provider request'); };
    try {
      const reply = await withEngineConfig({
        sql, schema, modules: moduleLoaders(), topicSecret: 'test-secret', notify: async () => {},
      }, () => runAction(newRoot(identity), { component: '', udfPath: 'whatChanged:enable' }, args));
      process.stdout.write(JSON.stringify(reply));
    } finally {
      await sql.end();
    }
  `;
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script, input], { timeout: 30_000 });
  expect(JSON.parse(stdout)).toEqual({
    productId: old.productId, slug: old.slug, publicUrl: CHANGES + '/' + old.slug, notice: null,
  });
  expect((await w.stored()).credential).toBe(credential);
  expect(w.standin.tokens).toHaveLength(1);
  expect(commands(w.standin)).toEqual(['product.enable']);
  expect((await refusal(w.asha.action(api.whatChanged.enable, { ...args, slug: 'different' }))).code).toBe('bad_request');
  expect(commands(w.standin)).toEqual(['product.enable']);
});

test('losing the provider enable reply fences that operation ID after compensation', async () => {
  const w = await world();
  const args = enableArgs(w, { operationId: 'hosted-enable-interrupted-01' });
  cut(w, 'product.enable', 'after');
  expect((await refusal(w.asha.action(api.whatChanged.enable, args))).code).toBe('service_unreachable');
  expect((await refusal(w.asha.action(api.whatChanged.enable, args))).code).toBe('enable_ended');
  expect(commands(w.standin)).toEqual(['product.enable', 'token.revoke']);
  expect(w.standin.liveTokens()).toEqual([]);
});

test('a hosted unlink with a lost revoke reply keeps its exact reply and a sealed reconciliation request', async () => {
  const w = await world();
  await w.asha.action(api.whatChanged.enable, enableArgs(w));
  const link = await w.stored();
  cut(w, 'token.revoke', 'after');
  const args = { projectId: w.projectId, operationId: 'hosted-unlink-replay-0001', productId: link.productId };
  const first = await w.asha.action(api.whatChanged.unlink, args);
  expect(first).toMatchObject({ revoked: false, notice: expect.stringContaining('could not be revoked') });
  expect(await w.stored()).toBeUndefined();
  expect(await w.asha.action(api.whatChanged.unlink, args)).toEqual(first);
  expect(commands(w.standin)).toEqual(['product.enable', 'token.revoke']);
  const saved = () => w.t.run(async (ctx) => (await ctx.db.query('releaseCommandAttempts').withIndex(
    'by_workspaceId', (q: any) => q.eq('workspaceId', w.workspaceId),
  ).collect()).find((row: any) => row.operationId === args.operationId));
  expect((await saved())?.reply).toMatchObject({ state: 'done', result: first, reconciliation: {
    projectId: w.projectId, link: { credential: link.credential }, tries: 0,
  } });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1000);
    await w.t.withEngine(() => runDueJobs());
    expect((await saved())?.reply).toEqual({ state: 'done', result: first });
    expect(await w.asha.action(api.whatChanged.unlink, args)).toEqual(first);
    expect(commands(w.standin)).toEqual(['product.enable', 'token.revoke', 'token.revoke']);
  } finally {
    vi.useRealTimers();
  }
});
