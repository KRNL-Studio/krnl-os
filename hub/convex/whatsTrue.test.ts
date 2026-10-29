// what's true? (docs/whats-true.md, WST-5): Enable docs, the sealed token, the Docs page's reads, the docs tools and
// the signed events that open and close `docs` issues. On the real engine, against a stand-in what's true? that
// checks the assertion and the token the way what's true? does (tests/helpers/whats-true-standin.mjs).
import { createHmac, randomBytes } from 'node:crypto';
import { ConvexError } from 'convex/values';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { sha256 } from './keys';
import { EVENTS_PATH, permitted, remote, unseal, verifyEvent } from './lib/whatsTrue';
import { setup } from '../tests/setup';
import { ENCRYPTION_KEY, OS, routedFetch, workosStub } from '../tests/helpers/provisioning';
import { createWhatsTrue } from '../tests/helpers/whats-true-standin.mjs';

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const TRUE = 'https://true.krnl.studio';
const S1 = randomBytes(32).toString('hex');
const S2 = randomBytes(32).toString('hex');
const PEOPLE = {
  asha: { sub: 'user_01ASHA', name: 'Asha Rao', email: 'asha@example.com' },
  bea: { sub: 'user_02BEA', name: 'Bea Bose', email: 'bea@example.com' },
  eli: { sub: 'user_03ELI', name: 'Eli Edit', email: 'eli@example.com' },
  ben: { sub: 'user_05BEN', name: 'Ben Blocked', email: 'ben@example.com' },
} as const;

function env(over: Record<string, string> = {}) {
  const all: Record<string, string> = {
    WORKOS_API_KEY: 'sk_test_key',
    WORKOS_CLIENT_ID: 'client_main',
    ATLAS_PUBLIC_URL: OS,
    WHATS_TRUE_ORIGIN: TRUE,
    WHATS_TRUE_SECRET: S1,
    WHATS_TRUE_ENCRYPTION_KEY: ENCRYPTION_KEY,
    ...over,
  };
  for (const [name, value] of Object.entries(all)) vi.stubEnv(name, value);
}

const message = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ConvexError ? (e.data as { code: string; message: string }) : { code: 'thrown', message: String(e) };
  }
  throw new Error('Expected it to be refused');
};

/** A KRNL OS that can enable docs, with a project: asha owns it, bea is an admin, eli can edit, ben cannot see its
 *  knowledge. In what's true?, asha owns the workspace Acme. */
async function world(over: Record<string, string> = {}) {
  env(over);
  const t = setup();
  const workos = workosStub();
  for (const p of Object.values(PEOPLE)) workos.person(p.sub, { email: p.email, first_name: p.name.split(' ')[0], last_name: p.name.split(' ')[1] });
  const wt = createWhatsTrue({ origin: TRUE, krnlOrigin: OS, secrets: [S1] });
  wt.addWorkspace('ws_acme', 'Acme', [PEOPLE.asha.sub]);
  vi.stubGlobal('fetch', routedFetch({ workos, other: (request) => {
    if (new URL(request.url).origin === TRUE) return wt.handle(request);
    throw new TypeError(`The test closed the network: ${request.url}`);
  } }));
  const as = async (who: (typeof PEOPLE)[keyof typeof PEOPLE]) => {
    const person = t.withIdentity({ name: who.name, email: who.email, tokenIdentifier: `test|${who.sub}`, subject: who.sub });
    await person.mutation(api.users.ensure, {});
    return person;
  };
  const asha = await as(PEOPLE.asha);
  const [bea, eli, ben] = [await as(PEOPLE.bea), await as(PEOPLE.eli), await as(PEOPLE.ben)];
  const workspaceId = await asha.mutation(api.workspaces.create, { name: 'Studio' });
  const projectId: Id<'projects'> = await asha.mutation(api.projects.create, { workspaceId, name: 'Cube Arena' });
  const memberOf: Record<string, Id<'members'>> = {};
  await t.run(async (ctx: any) => {
    for (const [who, role, level] of [
      [PEOPLE.bea, 'admin', 'edit'],
      [PEOPLE.eli, 'member', 'edit'],
      [PEOPLE.ben, 'member', 'none'],
    ] as const) {
      const user = await ctx.db.query('users').withIndex('by_tokenIdentifier', (q: any) => q.eq('tokenIdentifier', `test|${who.sub}`)).unique();
      const id = await ctx.db.insert('members', { workspaceId, userId: user._id, name: who.name, kind: 'human', role });
      memberOf[who.sub] = id;
      await ctx.db.insert('grants', { workspaceId, memberId: id, projectId, perms: { chat: 'none', issues: level, docs: level, boards: 'none', agents: 'none' } });
    }
    const user = await ctx.db.query('users').withIndex('by_tokenIdentifier', (q: any) => q.eq('tokenIdentifier', `test|${PEOPLE.asha.sub}`)).unique();
    memberOf[PEOPLE.asha.sub] = (await ctx.db.query('members').withIndex('by_userId_and_workspaceId', (q: any) => q.eq('userId', user._id).eq('workspaceId', workspaceId)).unique())._id;
  });
  const link = () => t.run((ctx) => ctx.db.query('whatsTrueLinks').withIndex('by_projectId', (q) => q.eq('projectId', projectId)).first());
  const issues = () => t.run((ctx) => ctx.db.query('issues').withIndex('by_projectId_and_number', (q) => q.eq('projectId', projectId)).collect());
  const activity = (issueId: Id<'issues'>) => t.run((ctx) => ctx.db.query('issueActivity').withIndex('by_issueId', (q) => q.eq('issueId', issueId)).collect());
  return { t, wt, asha, bea, eli, ben, workspaceId, projectId, memberOf, link, issues, activity };
}
type World = Awaited<ReturnType<typeof world>>;

async function enabled(w: World) {
  await w.asha.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme' });
  return w.wt.products[0];
}

test('Enable docs makes the product and a token as the person, seals the token, and names the project page', async () => {
  const w = await world();
  expect(await w.asha.query(api.whatsTrue.status, { projectId: w.projectId })).toEqual({ product: null, canManage: true, available: true, provisioning: TRUE });
  expect(await w.eli.query(api.whatsTrue.status, { projectId: w.projectId })).toEqual({ product: null, canManage: false, available: true, provisioning: null });
  expect(await w.asha.action(api.whatsTrue.products, { projectId: w.projectId })).toEqual({ workspaces: [{ id: 'ws_acme', name: 'Acme', products: [] }], signUp: null });

  expect(await w.asha.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme' })).toEqual({ name: 'Cube Arena', appUrl: `${TRUE}/app/p/cube-arena` });
  const [product] = w.wt.products;
  expect(product.krnlProject).toEqual({ id: w.projectId, name: 'Cube Arena', url: `${OS}/w/${w.workspaceId}/p/${w.projectId}/product-docs` });
  const [token] = w.wt.liveTokens();
  expect(token).toMatchObject({ productId: product.id, krnlProject: w.projectId });
  const saved = (await w.link())!;
  expect(saved).toMatchObject({ origin: TRUE, productId: product.id, tokenId: token.id, remoteWorkspaceId: 'ws_acme', name: 'Cube Arena', slug: 'cube-arena', enabledBy: w.memberOf[PEOPLE.asha.sub] });
  expect(saved.credential).not.toContain(token.token.slice(3, 20));
  expect(unseal(saved.credential, w.projectId)).toBe(token.token);
  // Sealed to this project: a copy moved to another does not open.
  expect(() => unseal(saved.credential, 'another')).toThrow();
  expect(await w.eli.query(api.whatsTrue.status, { projectId: w.projectId })).toEqual({
    product: { name: 'Cube Arena', slug: 'cube-arena', appUrl: `${TRUE}/app/p/cube-arena`, provisioned: true },
    canManage: false,
    available: true,
    provisioning: null,
  });
});

test('a server without WHATS_TRUE_ENCRYPTION_KEY offers no way to link docs, and refuses one', async () => {
  const w = await world();
  vi.stubEnv('WHATS_TRUE_ENCRYPTION_KEY', '');
  expect(await w.asha.query(api.whatsTrue.status, { projectId: w.projectId })).toEqual({ product: null, canManage: true, available: false, provisioning: null });
  expect(await message(w.asha.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme' }))).toMatchObject({ code: 'not_configured' });
  expect(w.wt.liveTokens()).toEqual([]);
});

test('only an owner or admin links docs, and someone who cannot see the knowledge sees nothing', async () => {
  const w = await world();
  // One at a time: a call started before the previous one is awaited would reject with nothing listening.
  for (const call of [
    () => w.eli.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme' }),
    () => w.eli.action(api.whatsTrue.products, { projectId: w.projectId }),
    () => w.eli.action(api.whatsTrue.link, { projectId: w.projectId, origin: TRUE, token: `wt_${'a'.repeat(64)}` }),
    () => w.eli.action(api.whatsTrue.unlink, { projectId: w.projectId }),
  ])
    expect(await message(call())).toEqual({ code: 'forbidden', message: 'Only an owner or admin can link docs' });
  expect((await message(w.ben.query(api.whatsTrue.status, { projectId: w.projectId }))).code).toBe('forbidden');
  expect((await message(w.ben.action(api.whatsTrue.overview, { projectId: w.projectId }))).code).toBe('forbidden');
  // Nothing was asked of what's true?.
  expect(w.wt.calls).toEqual([]);
});

test('an admin who owns no what\'s true? workspace is sent to make one, and cannot enable in someone else\'s', async () => {
  const w = await world();
  expect(await w.bea.action(api.whatsTrue.products, { projectId: w.projectId })).toEqual({ workspaces: [], signUp: `${TRUE}/app` });
  expect(await message(w.bea.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme' }))).toMatchObject({ code: 'not_owner' });
  expect(await w.link()).toBeNull();
});

test('enabling again replaces the token, another product needs an unlink first, and unlinking revokes the token', async () => {
  const w = await world();
  const product = await enabled(w);
  const first = w.wt.liveTokens()[0];
  await w.asha.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme', productId: product.id });
  const second = w.wt.liveTokens();
  expect(second).toHaveLength(1);
  expect(second[0].id).not.toBe(first.id);
  expect(unseal((await w.link())!.credential, w.projectId)).toBe(second[0].token);

  const other = w.wt.addProduct('ws_acme', 'Other', 'other');
  expect(await message(w.asha.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme', productId: other.id }))).toEqual({
    code: 'conflict',
    message: 'This project already has docs linked. Unlink them first.',
  });

  expect(await w.bea.action(api.whatsTrue.unlink, { projectId: w.projectId })).toEqual({ revoked: false, notice: expect.stringContaining('could not be revoked') });
  // Bea does not own the what's true? workspace, so the token stays live and she is told what to do. Asha can revoke.
  expect(w.wt.liveTokens()).toHaveLength(1);
  await w.asha.action(api.whatsTrue.enable, { projectId: w.projectId, workspaceId: 'ws_acme', productId: product.id });
  expect(await w.asha.action(api.whatsTrue.unlink, { projectId: w.projectId })).toEqual({ revoked: true, notice: null });
  expect(w.wt.liveTokens().filter((t) => t.krnlProject === w.projectId)).toHaveLength(0);
  expect(await w.link()).toBeNull();
});

test('a self-hosted what\'s true? links with a token for one product, and a token it does not accept is refused', async () => {
  const w = await world();
  const product = w.wt.addProduct('ws_acme', 'Docs', 'docs-site');
  const token = w.wt.addToken(product.id);
  expect(await message(w.asha.action(api.whatsTrue.link, { projectId: w.projectId, origin: TRUE, token: 'not a token' }))).toMatchObject({ code: 'bad_request' });
  expect(await message(w.asha.action(api.whatsTrue.link, { projectId: w.projectId, origin: 'https://evil.example', token: token.token }))).toMatchObject({ code: 'origin_not_approved' });
  expect(await message(w.asha.action(api.whatsTrue.link, { projectId: w.projectId, origin: TRUE, token: `wt_${'0'.repeat(64)}` }))).toMatchObject({ code: 'token_rejected' });
  expect(await w.asha.action(api.whatsTrue.link, { projectId: w.projectId, origin: `${TRUE}/`, token: token.token })).toEqual({ name: 'Docs', appUrl: `${TRUE}/app/p/docs-site` });
  const saved = (await w.link())!;
  expect(saved).toMatchObject({ productId: product.id, slug: 'docs-site' });
  expect(saved.tokenId).toBeUndefined();
  expect((await w.asha.query(api.whatsTrue.status, { projectId: w.projectId })).product).toMatchObject({ provisioned: false });
  expect(await message(w.asha.action(api.whatsTrue.link, { projectId: w.projectId, origin: TRUE, token: token.token }))).toMatchObject({ code: 'conflict' });
});

test('the Docs page reads health by tier, open stale records with reasons and docs due, with the token, and nothing else', async () => {
  const w = await world();
  const product = await enabled(w);
  product.repo = 'acme/cube';
  product.enforced = true;
  const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
  w.wt.docs.set(product.id, [
    { docId: 'refunds', title: 'Refunds', tier: 'support', status: 'published', due: '2020-01-01' },
    { docId: 'privacy', title: 'Privacy policy', tier: 'legal', status: 'published', due: soon },
    { docId: 'faq', title: 'FAQ', tier: 'support', status: 'published', due: null },
    { docId: 'draft', title: 'Draft', tier: 'support', status: 'draft', due: null },
  ]);
  w.wt.records.set(product.id, [
    { id: 'stl_1', docId: 'refunds', docTitle: 'Refunds', tier: 'support', status: 'open', openedAt: 1, krnlIssue: { key: 'CA-1', url: `${OS}/i` }, reasons: [{ kind: 'paths', pr: 12, title: 'Change refund window', files: ['app/billing.ts'] }, { kind: 'fact', key: 'refund_days', was: { value: '14' }, now: { value: '30', status: 'active' }, pr: 12 }] },
    { id: 'stl_0', docId: 'faq', docTitle: 'FAQ', tier: 'support', status: 'cleared', openedAt: 0, krnlIssue: null, reasons: [] },
  ]);
  w.wt.calls.length = 0;
  const seen = await w.eli.action(api.whatsTrue.overview, { projectId: w.projectId });
  expect(seen.product).toEqual({ name: 'Cube Arena', appUrl: `${TRUE}/app/p/cube-arena`, repo: 'acme/cube', enforced: true, indexedAt: null, indexError: null });
  expect(seen.tiers).toEqual([
    { tier: 'legal', published: 1, stale: 0, overdue: 0 },
    { tier: 'support', published: 2, stale: 1, overdue: 1 },
  ]);
  expect(seen.stale).toEqual([
    {
      id: 'stl_1',
      docTitle: 'Refunds',
      tier: 'support',
      status: 'open',
      openedAt: 1,
      url: `${TRUE}/app/p/cube-arena/stale/stl_1`,
      issue: { key: 'CA-1', url: `${OS}/i` },
      reasons: ['PR 12, "Change refund window", changed app/billing.ts', 'refund_days changed from "14" to "30" in PR 12'],
    },
  ]);
  expect(seen.due).toEqual([
    { docId: 'refunds', title: 'Refunds', tier: 'support', due: '2020-01-01', url: `${TRUE}/app/p/cube-arena/docs/refunds` },
    { docId: 'privacy', title: 'Privacy policy', tier: 'legal', due: soon, url: `${TRUE}/app/p/cube-arena/legal/privacy` },
  ]);
  expect(w.wt.calls.map((c) => c.command).sort()).toEqual(['docs.list', 'stale.list', 'workspace.get']);

  // A token what's true? no longer accepts says so, in KRNL OS's words.
  for (const t of w.wt.tokens) t.revokedAt = 1;
  expect(await message(w.eli.action(api.whatsTrue.overview, { projectId: w.projectId }))).toMatchObject({ code: 'token_rejected' });
});

test('KRNL OS never sends what\'s true? a command that approves, answers or dismisses', async () => {
  for (const command of ['review.decide', 'stale.answer', 'stale.dismiss', 'legal.counsel', 'legal.notice', 'token.create', 'product.update', 'manifest.push', 'stale.note'])
    expect(permitted(command), command).toBe(false);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  env();
  expect(await message(remote(TRUE, `wt_${'a'.repeat(64)}`, 'review.decide', { decision: 'approve' }))).toMatchObject({ code: 'forbidden' });
  expect(fetch).not.toHaveBeenCalled();
});

test('agents read a project\'s docs through the docs tools, with only the arguments each tool takes', async () => {
  const w = await world();
  const product = await enabled(w);
  w.wt.docs.set(product.id, [{ docId: 'refunds', title: 'Refunds', tier: 'support', status: 'published', due: null, text: 'Refunds within 14 days.' }]);
  w.wt.facts.set(product.id, [{ key: 'refund_days', value: '14' }, { key: 'plan', value: 'Pro' }]);
  const { key } = await w.asha.mutation(api.keys.create, { workspaceId: w.workspaceId, label: 'Laptop' });
  const tokenHash = await sha256(key);
  const agent = 'claude-code@laptop';
  const call = (action: string, args: Record<string, unknown>) => w.t.action(internal.agentDispatch.dispatch, { tokenHash, agent, action, args }) as Promise<any>;
  expect(await call('docs_list', { project: 'Cube Arena' })).toMatchObject({ error: { message: 'Check in before reading docs' } });
  await w.t.mutation(internal.agentApi.call, { tokenHash, agent, action: 'checkin', args: {} });
  w.wt.calls.length = 0;

  expect((await call('docs_list', { project: 'Cube Arena', tier: 'support' })).result.docs).toHaveLength(1);
  expect((await call('docs_get', { project: 'Cube Arena', docId: 'refunds' })).result.doc.title).toBe('Refunds');
  expect((await call('docs_check', { project: 'Cube Arena', text: 'Refunds within 24 hours.', tier: 'support' })).result.findings).toHaveLength(1);
  expect((await call('facts_get', { project: 'Cube Arena', key: 'plan' })).result).toEqual({ fact: { key: 'plan', value: 'Pro' } });
  expect((await call('facts_usage', { project: 'Cube Arena', key: 'refund_days' })).result.fact.value).toBe('14');
  expect((await call('stale_list', { project: 'Cube Arena', status: 'active' })).result).toEqual({ records: [] });
  expect(w.wt.calls.map((c) => [c.command, c.args])).toEqual([
    ['docs.list', { tier: 'support' }],
    ['docs.get', { docId: 'refunds' }],
    ['docs.check', { text: 'Refunds within 24 hours.', tier: 'support' }],
    ['facts.list', {}],
    ['facts.usage', { key: 'refund_days' }],
    ['stale.list', { status: 'active' }],
  ]);

  // What a tool does not take is refused before anything is sent, and what's true?'s own refusals come back.
  w.wt.calls.length = 0;
  expect(await call('stale_list', { project: 'Cube Arena', command: 'review.decide' })).toMatchObject({ status: 400 });
  expect(await call('docs_get', { project: 'Cube Arena', docId: 'nope' })).toMatchObject({ status: 404, error: { message: "what's true?: Doc not found on the default branch." } });
  expect(await call('facts_get', { project: 'Cube Arena', key: 'nope' })).toMatchObject({ status: 404 });
  expect(w.wt.calls.map((c) => c.command)).toEqual(['docs.get', 'facts.list']);

  const bare = await w.asha.mutation(api.projects.create, { workspaceId: w.workspaceId, name: 'Bare' });
  expect(await call('docs_list', { project: bare })).toMatchObject({ status: 404, error: { message: expect.stringContaining('has no docs linked') } });
  expect(await call('docs_list', {})).toMatchObject({ status: 400 });
});

/* ---- events ---- */

function signer(w: World, secret = S1) {
  return async (event: unknown, at = Date.now(), body = JSON.stringify(event)) => {
    const ts = String(Math.floor(at / 1000));
    const signature = `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
    const response = await w.t.fetch(EVENTS_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-whats-true-timestamp': ts, 'x-whats-true-signature': signature },
      body,
    });
    return { status: response.status, body: await response.json() };
  };
}
function event(w: World, productId: string, type: 'stale.opened' | 'stale.cleared' | 'stale.dismissed', record: Record<string, unknown>) {
  const id = record.id as string;
  return {
    id: `${type}:${id}`,
    type,
    at: Date.now(),
    project: { id: w.projectId },
    product: { id: productId, name: 'Cube Arena', slug: 'cube-arena', url: `${TRUE}/app/p/cube-arena` },
    record: { url: `${TRUE}/app/p/cube-arena/stale/${id}`, docId: 'refunds', docTitle: 'Refunds', tier: 'support', prs: [12], ...record },
  };
}

test('a stale support doc opens one docs issue, a repeat is answered the same, and approving the fix closes it', async () => {
  const w = await world();
  const product = await enabled(w);
  const send = signer(w);
  const opened = event(w, product.id, 'stale.opened', { id: 'stl_1', title: 'Update Refunds for Change refund window', body: 'Refunds may no longer be true.', approvers: ['asha@example.com'] });
  const first = await send(opened);
  expect(first.status).toBe(200);
  expect(first.body).toEqual({ ok: true, data: { issue: { key: expect.stringMatching(/^[A-Z]+-1$/), url: expect.stringContaining(`${OS}/w/${w.workspaceId}/p/${w.projectId}/issues/`) } } });
  expect(await send(opened)).toEqual(first);
  const [issue] = await w.issues();
  expect(await w.issues()).toHaveLength(1);
  expect(issue).toMatchObject({ title: 'Update Refunds for Change refund window', description: 'Refunds may no longer be true.', status: 'todo', labels: ['docs'], creatorId: w.memberOf[PEOPLE.asha.sub] });
  expect(issue.assigneeId).toBeUndefined();
  expect((await w.activity(issue._id)).map((a) => [a.source?.name, a.body])).toEqual([["what's true?", 'opened it: a doc may no longer be true']]);

  const cleared = await send(event(w, product.id, 'stale.cleared', { id: 'stl_1', reason: 'approved' }));
  expect(cleared).toEqual({ status: 200, body: { ok: true, data: { moved: true } } });
  expect((await w.t.run((ctx) => ctx.db.get('issues', issue._id)))!.status).toBe('done');
  expect((await w.activity(issue._id)).at(-1)).toMatchObject({ source: { name: "what's true?", url: `${TRUE}/app/p/cube-arena/stale/stl_1` }, body: 'moved it from Todo to Done: the doc is true again' });
  // A close for a record whose issue is already finished, or that never opened one, moves nothing.
  expect((await send(event(w, product.id, 'stale.dismissed', { id: 'stl_1' }))).body).toEqual({ ok: true, data: { moved: false } });
  expect((await send(event(w, product.id, 'stale.cleared', { id: 'stl_9' }))).body).toEqual({ ok: true, data: { moved: false } });
});

test('a legal question goes to a person who may approve legal docs, never to an agent, and a dismissal cancels it', async () => {
  const w = await world();
  const product = await enabled(w);
  const send = signer(w);
  const legal = { tier: 'legal', docTitle: 'Privacy policy', title: 'Legal question: does a change affect Privacy policy?', body: '**Does it?**' };
  await send(event(w, product.id, 'stale.opened', { id: 'stl_2', ...legal, approvers: ['nobody@example.com', 'ben@example.com', 'eli@example.com'] }));
  await send(event(w, product.id, 'stale.opened', { id: 'stl_3', ...legal, approvers: ['claude-code@laptop'] }));
  const [withEli, unassigned] = (await w.issues()).sort((a, b) => a.number - b.number);
  // Ben is listed first but cannot see the project's issues, so the question goes to Eli.
  expect(withEli).toMatchObject({ labels: ['docs', 'legal'], priority: 2, assigneeId: w.memberOf[PEOPLE.eli.sub] });
  expect(unassigned.assigneeId).toBeUndefined();
  await send(event(w, product.id, 'stale.dismissed', { id: 'stl_2' }));
  expect((await w.t.run((ctx) => ctx.db.get('issues', withEli._id)))!.status).toBe('canceled');
});

test('events must be signed, recent and for the linked product', async () => {
  const w = await world({ WHATS_TRUE_SECRET: `${S1},${S2}` });
  const product = await enabled(w);
  const opened = event(w, product.id, 'stale.opened', { id: 'stl_1', title: 'Update Refunds', body: '' });
  expect((await signer(w, randomBytes(32).toString('hex'))(opened)).status).toBe(401);
  expect((await signer(w)(opened, Date.now() - 6 * 60_000)).status).toBe(401);
  expect((await signer(w)(opened, Date.now(), JSON.stringify(opened) + ' ')).status).toBe(200);
  // During a rotation either secret is accepted.
  expect((await signer(w, S2)(event(w, product.id, 'stale.opened', { id: 'stl_4', title: 'Update Refunds', body: '' }))).status).toBe(200);
  expect((await signer(w)(event(w, 'prd_other', 'stale.opened', { id: 'stl_5', title: 'x', body: '' }))).body).toMatchObject({ ok: false, error: { code: 'not_linked' } });
  expect((await signer(w)({ ...opened, id: 'stale.opened:stl_other' })).status).toBe(400);
  expect((await signer(w)({ ...opened, project: { id: 'nope' } })).status).toBe(404);

  const tampered = JSON.stringify(opened);
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = `sha256=${createHmac('sha256', S1).update(`${ts}.${tampered}`).digest('hex')}`;
  expect(verifyEvent([S1], ts, signature, tampered)).toBe(true);
  expect(verifyEvent([S1], ts, signature, tampered.replace('Refunds', 'Refundz'))).toBe(false);
  expect(verifyEvent([S1], ts, signature.toUpperCase(), tampered)).toBe(false);

  vi.stubEnv('WHATS_TRUE_SECRET', '');
  expect((await signer(w)(opened)).status).toBe(404);
});

test('issues are filed by an owner when whoever enabled docs can no longer file them', async () => {
  const w = await world();
  const product = await enabled(w);
  await w.t.run(async (ctx) => {
    const link = (await ctx.db.query('whatsTrueLinks').withIndex('by_projectId', (q) => q.eq('projectId', w.projectId)).first())!;
    await ctx.db.patch('whatsTrueLinks', link._id, { enabledBy: w.memberOf[PEOPLE.ben.sub] });
  });
  await signer(w)(event(w, product.id, 'stale.opened', { id: 'stl_1', title: 'Update Refunds', body: '' }));
  expect((await w.issues())[0].creatorId).toBe(w.memberOf[PEOPLE.asha.sub]);
});

test('a workspace with docs linked is not deleted until they are unlinked, so the token is revoked', async () => {
  const w = await world();
  await enabled(w);
  const asha = w.t.withIdentity({ name: PEOPLE.asha.name, email: PEOPLE.asha.email, tokenIdentifier: `test|${PEOPLE.asha.sub}`, subject: PEOPLE.asha.sub, sessionId: 'session-asha' });
  await w.t.run(async (ctx) => {
    await ctx.db.insert('signIns', { sid: 'session-asha', at: Date.now() });
  });
  expect(await message(asha.mutation(api.workspaceDeletion.schedule, { workspaceId: w.workspaceId, confirm: 'Studio' }))).toMatchObject({
    message: 'Unlink Cube Arena’s docs first, on its Docs page, so the token is revoked',
  });
  await w.asha.action(api.whatsTrue.unlink, { projectId: w.projectId });
  expect(await asha.mutation(api.workspaceDeletion.schedule, { workspaceId: w.workspaceId, confirm: 'Studio' })).toMatchObject({ at: expect.any(Number) });
});
