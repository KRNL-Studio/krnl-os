// A stand-in for what's true? (true.krnl.studio): its provisioning endpoint (POST /api/integration/krnl/provision)
// and its command endpoint as a product token calls it (POST /api/command). Plain `Request` in, `Response` out.
//
// It is written from lib/server/krnl-provision.ts and lib/server/commands.ts in rohit3a/whats-true, without sharing
// code with KRNL OS: the assertion is checked by provision-standin.mjs's `assertionIdentity`, by hand with
// node:crypto. A token answers only the commands what's true? lets a token run, and never the ones only a person
// signed in to what's true? can (approving, answering, dismissing). When those files change, change this one.
import { createHash, randomBytes } from 'node:crypto';
import { assertionIdentity, PROVISION_PATH } from './provision-standin.mjs';

const sha = (text) => createHash('sha256').update(text).digest('hex');
const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
/** What what's true? lets a token with the read scope run (lib/contracts.ts, `token: 'read'`). */
const TOKEN_READS = new Set(['workspace.get', 'github.status', 'docs.list', 'docs.get', 'docs.check', 'docs.report', 'facts.list', 'facts.usage', 'stale.list', 'stale.get', 'review.list', 'review.get', 'legal.versions', 'audit.list']);
/** Never a token's, whatever its scopes. */
const PERSON_ONLY = new Set(['review.decide', 'stale.answer', 'stale.dismiss', 'legal.counsel', 'legal.notice', 'workspace.create', 'workspace.delete', 'product.delete']);

class Refusal extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}
const refuse = (code, message, status = 400) => { throw new Refusal(code, message, status); };
const text = (value, field, max = 100) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) refuse('invalid_arguments', `${field}: invalid`);
  return value.trim();
};

/** @param {{ origin: string, krnlOrigin: string, secrets: string[] }} settings
 *  `origin` is its PUBLIC_ORIGIN, `krnlOrigin` its KRNL_OS_ORIGIN and `secrets` its KRNL_OS_SECRET. */
export function createWhatsTrue({ origin, krnlOrigin, secrets }) {
  const audience = `${origin}${PROVISION_PATH}`;
  const workspaces = new Map();
  const products = [];
  const tokens = [];
  const s = {
    origin,
    audience,
    /** Every request: { path, command, args, status }. */
    calls: [],
    workspaces,
    products,
    tokens,
    /** What a product's token reads, by product id. */
    docs: new Map(),
    records: new Map(),
    facts: new Map(),
    addWorkspace: (id, name, owners) => { workspaces.set(id, { id, name, owners: new Set(owners) }); return id; },
    addProduct: (workspaceId, name, slug, extra = {}) => { const p = { id: `prd_${randomBytes(6).toString('hex')}`, workspaceId, name, slug, repo: '', enforced: null, indexedAt: null, indexError: null, ...extra }; products.push(p); return p; },
    /** A token made by hand in what's true?, as a self-hoster would paste. */
    addToken: (productId) => { const p = products.find((x) => x.id === productId); const t = { id: `tok_${randomBytes(6).toString('hex')}`, workspaceId: p.workspaceId, productId, token: `wt_${randomBytes(32).toString('hex')}`, revokedAt: null }; tokens.push(t); return t; },
    liveTokens: () => tokens.filter((t) => !t.revokedAt),
    handle,
  };

  const owned = (who, workspaceId) => {
    const w = workspaces.get(workspaceId);
    if (!w) refuse('forbidden', 'Workspace unavailable', 403);
    if (!w.owners.has(who.sub)) refuse('forbidden', 'Insufficient permission', 403);
    return w;
  };
  const held = (p) => !!p.krnlProject && tokens.some((t) => t.productId === p.id && t.krnlProject === p.krnlProject.id && !t.revokedAt);

  function list(who) {
    const mine = [...workspaces.values()].filter((w) => w.owners.has(who.sub));
    if (!mine.length) return { workspaces: [], signUp: `${origin}/app` };
    return { workspaces: mine.map((w) => ({ id: w.id, name: w.name, products: products.filter((p) => p.workspaceId === w.id).map((p) => ({ id: p.id, name: p.name, slug: p.slug, repo: p.repo, ...(held(p) ? { krnlProject: p.krnlProject } : {}) })) })) };
  }

  function enable(who, a) {
    for (const key of Object.keys(a)) if (!['workspaceId', 'krnlProject', 'productId', 'name', 'slug'].includes(key)) refuse('invalid_arguments', `${key}: unrecognized key`);
    const project = a.krnlProject ?? {};
    const krnlProject = { id: text(project.id, 'krnlProject.id'), name: text(project.name, 'krnlProject.name'), url: project.url };
    let urlOrigin = null;
    try { urlOrigin = new URL(krnlProject.url).origin; } catch { /* refused below */ }
    if (urlOrigin !== krnlOrigin) refuse('invalid_arguments', 'krnlProject.url: Use an address on KRNL OS');
    const workspaceId = text(a.workspaceId, 'workspaceId');
    owned(who, workspaceId);
    let product;
    if (a.productId !== undefined) {
      product = products.find((p) => p.id === a.productId && p.workspaceId === workspaceId);
      if (!product) refuse('not_found', 'Product not found.', 404);
      if (product.krnlProject && product.krnlProject.id !== krnlProject.id && held(product)) refuse('conflict', 'This product is already linked to another KRNL OS project.', 409);
    } else {
      const name = a.name === undefined ? krnlProject.name : text(a.name, 'name');
      const wanted = a.slug ?? slugOf(name);
      const holder = products.find((p) => p.slug === wanted);
      if (holder && holder.workspaceId === workspaceId && holder.krnlProject?.id === krnlProject.id) product = holder;
      else if (holder) refuse('conflict', `The address "${wanted}" is taken.`, 409);
      else product = s.addProduct(workspaceId, name, wanted);
    }
    product.krnlProject = krnlProject;
    const replaced = tokens.filter((t) => t.productId === product.id && t.krnlProject === krnlProject.id && !t.revokedAt);
    const made = { id: `tok_${randomBytes(6).toString('hex')}`, workspaceId, productId: product.id, token: `wt_${randomBytes(32).toString('hex')}`, krnlProject: krnlProject.id, revokedAt: null };
    tokens.push(made);
    for (const t of replaced) t.revokedAt = Date.now();
    return { productId: product.id, name: product.name, slug: product.slug, appUrl: `${origin}/app/p/${product.slug}`, token: made.token, tokenId: made.id };
  }

  function revoke(who, a) {
    const workspaceId = text(a.workspaceId, 'workspaceId');
    owned(who, workspaceId);
    const row = tokens.find((t) => t.token === a.token && t.workspaceId === workspaceId);
    if (!row || row.revokedAt) return { revoked: false };
    row.revokedAt = Date.now();
    return { revoked: true };
  }

  function command(token, name, args) {
    if (PERSON_ONLY.has(name)) refuse('forbidden', 'This needs a person signed in to what\'s true? in their browser.', 403);
    if (!TOKEN_READS.has(name)) refuse('forbidden', 'This token cannot run that command.', 403);
    if (args.productId !== undefined && args.productId !== token.productId) refuse('forbidden', 'This token belongs to another product.', 403);
    const product = products.find((p) => p.id === token.productId);
    const docs = s.docs.get(product.id) ?? [];
    if (name === 'workspace.get') return { products: [{ id: product.id, name: product.name, slug: product.slug, repo: product.repo, enforced: product.enforced, indexedAt: product.indexedAt, indexError: product.indexError }] };
    if (name === 'docs.list') return { docs: docs.filter((d) => (!args.tier || d.tier === args.tier) && (!args.status || d.status === args.status)) };
    if (name === 'docs.get') { const doc = docs.find((d) => d.docId === args.docId); return doc ? { doc } : refuse('not_found', 'Doc not found on the default branch.', 404); }
    if (name === 'docs.check') return { findings: /within \d+ hours/i.test(String(args.text)) ? [{ rule: 'promise', severity: 'block', match: 'within 24 hours' }] : [] };
    if (name === 'stale.list') { const all = s.records.get(product.id) ?? []; return { records: args.status === 'active' ? all.filter((r) => ['open', 'in_progress', 'in_review'].includes(r.status)) : all }; }
    if (name === 'facts.list') return { facts: s.facts.get(product.id) ?? [] };
    if (name === 'facts.usage') { const fact = (s.facts.get(product.id) ?? []).find((f) => f.key === args.key); return fact ? { fact, uses: [], mentions: [] } : refuse('not_found', `No fact "${args.key}" on the default branch.`, 404); }
    return {};
  }

  async function handle(request) {
    const url = new URL(request.url);
    const call = { path: url.pathname, method: request.method, status: 200 };
    s.calls.push(call);
    const answer = (status, body) => { call.status = status; return Response.json(body, { status }); };
    try {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') refuse('invalid_arguments', 'Expected a command envelope.');
      const args = body.args ?? {};
      call.command = body.command;
      call.args = args;
      if (request.method === 'POST' && url.pathname === PROVISION_PATH) {
        const who = assertionIdentity(request.headers.get('authorization'), { krnlOrigin, audience, secrets });
        if (body.command === 'products.list') return answer(200, { ok: true, data: list(who) });
        if (body.command === 'product.enable') return answer(200, { ok: true, data: enable(who, args) });
        if (body.command === 'token.revoke') return answer(200, { ok: true, data: revoke(who, args) });
        refuse('unknown_command', 'Unknown command.');
      }
      if (request.method === 'POST' && url.pathname === '/api/command') {
        const raw = /^Bearer (wt_[0-9a-f]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
        const token = raw && tokens.find((t) => t.token === raw && !t.revokedAt);
        if (!token) refuse('unauthorized', 'Invalid or revoked token.', 401);
        call.token = sha(raw).slice(0, 8);
        return answer(200, { ok: true, data: command(token, body.command, args) });
      }
      return answer(404, { ok: false, error: { code: 'not_found', message: 'Not found' } });
    } catch (e) {
      if (e && e.code && e.message && e.status) return answer(e.status, { ok: false, error: { code: e.code, message: e.message } });
      if (e && e.why) return answer(401, { ok: false, error: { code: 'unauthorized', message: 'Invalid KRNL assertion' } });
      throw e;
    }
  }
  return s;
}
