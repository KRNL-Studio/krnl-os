// A small stand-in what's true? for the Product docs journey (features/product-docs.md). It answers the two
// routes KRNL OS calls, plain `Request` in and `Response` out:
//
//   POST /api/integration/krnl/provision   Enable docs: products.list, product.enable, token.revoke, with the
//                                           person's signed assertion checked by provision-standin.mjs
//   POST /api/command                      a product token (Bearer wt_...): workspace.get, docs.list, stale.list
//
// and it sends signed events to KRNL OS (`send`), as what's true? does when a doc goes stale or is true again.
// What it answers is what the journey puts in it. Nothing here is a real service, token or person.
import { createHmac, randomBytes } from 'node:crypto';
import { assertionIdentity, PROVISION_PATH } from '../../../../../hub/tests/helpers/provision-standin.mjs';

const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/** @param {{ origin: string, krnlOrigin: string, secret: string }} settings */
export function createDocsStandin({ origin, krnlOrigin, secret }) {
  const audience = `${origin}${PROVISION_PATH}`;
  const s = {
    origin,
    /** Every request: { path, command, status }. Never a token. */
    calls: [],
    /** id -> { id, name, owners: Set<sub> } */
    workspaces: new Map(),
    /** { id, workspaceId, name, slug, repo, enforced, indexedAt, indexError, krnlProject } */
    products: [],
    /** { token, productId, workspaceId, revokedAt } */
    tokens: [],
    /** What a product token reads: docs.list's docs and stale.list's records. */
    docs: [],
    records: [],
    /** Set to answer every command with this status and error instead, e.g. { status: 401, code: 'unauthorized' }. */
    refuseCommands: null,
    addWorkspace(id, name, owners) { s.workspaces.set(id, { id, name, owners: new Set(owners) }); },
    addProduct(workspaceId, name, slug, extra = {}) {
      const p = { id: `prd_${randomBytes(6).toString('hex')}`, workspaceId, name, slug, repo: '', enforced: null, indexedAt: null, indexError: null, krnlProject: null, ...extra };
      s.products.push(p);
      return p;
    },
    /** A token made by hand, as a self-hoster would paste. */
    addToken(productId) {
      const p = s.products.find((x) => x.id === productId);
      const t = { token: `wt_${randomBytes(32).toString('hex')}`, productId, workspaceId: p.workspaceId, revokedAt: null };
      s.tokens.push(t);
      return t.token;
    },
    live: () => s.tokens.filter((t) => !t.revokedAt),
    handle,
    send,
  };

  const owned = (who, workspaceId) => {
    const w = s.workspaces.get(workspaceId);
    if (!w || !w.owners.has(who.sub)) throw fail(403, 'forbidden', 'Insufficient permission');
    return w;
  };
  const held = (p) => !!p.krnlProject && s.tokens.some((t) => t.productId === p.id && !t.revokedAt);

  function provision(who, command, a) {
    if (command === 'products.list') {
      const mine = [...s.workspaces.values()].filter((w) => w.owners.has(who.sub));
      return {
        workspaces: mine.map((w) => ({
          id: w.id,
          name: w.name,
          products: s.products.filter((p) => p.workspaceId === w.id).map((p) => ({ id: p.id, name: p.name, slug: p.slug, ...(held(p) ? { krnlProject: p.krnlProject } : {}) })),
        })),
      };
    }
    if (command === 'product.enable') {
      owned(who, a.workspaceId);
      if (new URL(a.krnlProject?.url ?? 'x:').origin !== krnlOrigin) throw fail(400, 'invalid_arguments', 'krnlProject.url: Use an address on KRNL OS');
      let product;
      if (a.productId) {
        product = s.products.find((p) => p.id === a.productId && p.workspaceId === a.workspaceId);
        if (!product) throw fail(404, 'not_found', 'Product not found.');
        if (held(product) && product.krnlProject.id !== a.krnlProject.id) throw fail(409, 'conflict', 'This product is already linked to another KRNL OS project.');
      } else {
        const name = a.name ?? a.krnlProject.name;
        const slug = a.slug ?? slugOf(name);
        if (s.products.some((p) => p.slug === slug)) throw fail(409, 'conflict', `The address "${slug}" is taken.`);
        product = s.addProduct(a.workspaceId, name, slug);
      }
      product.krnlProject = a.krnlProject;
      for (const t of s.tokens) if (t.productId === product.id && !t.revokedAt) t.revokedAt = Date.now();
      const token = s.addToken(product.id);
      return { productId: product.id, name: product.name, slug: product.slug, token, tokenId: `tok_${randomBytes(4).toString('hex')}` };
    }
    if (command === 'token.revoke') {
      owned(who, a.workspaceId);
      const t = s.tokens.find((x) => x.token === a.token && x.workspaceId === a.workspaceId && !x.revokedAt);
      if (!t) return { revoked: false };
      t.revokedAt = Date.now();
      return { revoked: true };
    }
    throw fail(400, 'unknown_command', 'Unknown command.');
  }

  function command(token, name, args) {
    if (s.refuseCommands) throw fail(s.refuseCommands.status, s.refuseCommands.code, s.refuseCommands.message ?? 'Refused.');
    const product = s.products.find((p) => p.id === token.productId);
    if (name === 'workspace.get') {
      const { id, name: productName, slug, repo, enforced, indexedAt, indexError } = product;
      return { products: [{ id, name: productName, slug, repo, enforced, indexedAt, indexError }] };
    }
    if (name === 'docs.list') return { docs: s.docs };
    if (name === 'stale.list') return { records: args.status === 'active' ? s.records.filter((r) => ['open', 'in_progress', 'in_review'].includes(r.status)) : s.records };
    throw fail(403, 'forbidden', 'This token cannot run that command.');
  }

  async function handle(request) {
    const path = new URL(request.url).pathname;
    const call = { path, status: 200 };
    s.calls.push(call);
    const answer = (status, body) => { call.status = status; return Response.json(body, { status }); };
    try {
      const body = await request.json().catch(() => null);
      if (!body || typeof body !== 'object') throw fail(400, 'invalid_arguments', 'Expected a command envelope.');
      call.command = body.command;
      if (request.method === 'POST' && path === PROVISION_PATH) {
        const who = assertionIdentity(request.headers.get('authorization'), { krnlOrigin, audience, secrets: [secret] });
        return answer(200, { ok: true, data: provision(who, body.command, body.args ?? {}) });
      }
      if (request.method === 'POST' && path === '/api/command') {
        const raw = /^Bearer (wt_[0-9a-f]{64})$/.exec(request.headers.get('authorization') ?? '')?.[1];
        const token = raw && s.tokens.find((t) => t.token === raw && !t.revokedAt);
        if (!token) throw fail(401, 'unauthorized', 'Invalid or revoked token.');
        return answer(200, { ok: true, data: command(token, body.command, body.args ?? {}) });
      }
      return answer(404, { ok: false, error: { code: 'not_found', message: 'Not found' } });
    } catch (e) {
      if (e.why) return answer(401, { ok: false, error: { code: 'unauthorized', message: 'Invalid KRNL assertion' } });
      if (e.status) return answer(e.status, { ok: false, error: { code: e.code, message: e.message } });
      throw e;
    }
  }

  /** Sends one signed event to KRNL OS, as what's true? does, and returns its answer. */
  async function send(type, { projectId, productId, record }) {
    const body = JSON.stringify({ id: `${type}:${record.id}`, type, project: { id: projectId }, product: { id: productId }, record });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
    const response = await fetch(`${krnlOrigin}/api/integration/whats-true/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-whats-true-timestamp': timestamp, 'x-whats-true-signature': signature },
      body,
    });
    return { status: response.status, body: await response.json() };
  }

  return s;
}
