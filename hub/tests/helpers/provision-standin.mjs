// A stand-in for what changed?'s provisioning endpoint (POST /api/integration/krnl/provision) and the product
// token route (POST /api/integration/krnl). It is plain `Request` in, `Response` out, so a test can hand it to a
// stubbed `fetch` and the verify journey can serve it over HTTPS.
//
// It is written from lib/server/krnl-provision.ts in rohit3a/what-changed (main, PR 19), without sharing code with
// KRNL OS: the assertion is checked here by hand with node:crypto, not with the library KRNL OS signs with, so a
// mismatch in `typ`, `iss`, `aud`, the lifetime or a claim fails here as it would there. When that file changes,
// change this one.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TYP = 'krnl-provision+jwt';
export const PROVISION_PATH = '/api/integration/krnl/provision';
const LIFETIME = 60;
const TOLERANCE = 5;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const RESERVED = new Set(['app', 'api', 'docs', 'embed', 'integrations', 'privacy', 'terms', 'signin', 'signin-with-chatgpt', 'signout-with-chatgpt', 'callback', 'p', 'c', 'rss', 'subscribe', 'unsubscribe', 'assets', 'widget', 'favicon', 'robots', 'sitemap']);
const slugOf = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const b64u = (text) => Buffer.from(text, 'base64url').toString('utf8');

class Refusal extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}
const refuse = (code, message, status) => { throw new Refusal(code, message, status); };

/** Who an `Authorization: KRNL <assertion>` header names, or a 401 that says no more than "Invalid KRNL assertion". */
export function assertionIdentity(header, { krnlOrigin, audience, secrets, now = () => Date.now() / 1000 }) {
  const no = (why) => { const e = new Refusal('unauthorized', 'Invalid KRNL assertion', 401); e.why = why; throw e; };
  const given = /^KRNL ([\w-]{1,4096}\.[\w-]{1,4096}\.[\w-]{1,4096})$/.exec(header ?? '');
  if (!given) return no('header');
  const [h, p, s] = given[1].split('.');
  let head, claims;
  try { head = JSON.parse(b64u(h)); claims = JSON.parse(b64u(p)); } catch { return no('malformed'); }
  if (!head || typeof head !== 'object' || !claims || typeof claims !== 'object') return no('malformed');
  // Exactly this type, so a sign-in token (or anything else KRNL OS signs) can never be replayed here.
  if (head.typ !== TYP) return no('typ');
  if (head.alg !== 'HS256') return no('alg');
  const signature = Buffer.from(s, 'base64url');
  const signed = secrets.some((secret) => {
    const want = createHmac('sha256', secret).update(`${h}.${p}`).digest();
    return want.length === signature.length && timingSafeEqual(want, signature);
  });
  if (!signed) return no('signature');
  for (const name of ['iss', 'aud', 'exp', 'iat', 'sub', 'email']) if (claims[name] === undefined) return no(`missing ${name}`);
  if (claims.iss !== krnlOrigin) return no('iss');
  if (claims.aud !== audience) return no('aud');
  const { iat, exp, sub, email, name } = claims;
  if (typeof iat !== 'number' || typeof exp !== 'number') return no('lifetime');
  if (exp <= now() - TOLERANCE) return no('expired');
  if (claims.nbf !== undefined && claims.nbf > now() + TOLERANCE) return no('nbf');
  if (exp - iat > LIFETIME || iat > now() + TOLERANCE) return no('lifetime');
  if (typeof sub !== 'string' || !sub || sub.length > 200) return no('sub');
  const address = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!EMAIL.test(address)) return no('email');
  if (claims.email_verified !== true) return no('email_verified');
  return { id: `workos:${sub}`, sub, email: address, name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : address.split('@')[0], jti: claims.jti };
}

const text200 = (value, field) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 200) refuse('invalid_arguments', `${field}: invalid`, 400);
  return value.trim();
};
const only = (object, allowed) => {
  if (!object || typeof object !== 'object' || Array.isArray(object)) refuse('invalid_arguments', 'Command arguments must be an object', 400);
  for (const key of Object.keys(object)) if (!allowed.includes(key)) refuse('invalid_arguments', `${key}: unrecognized key`, 400);
  return object;
};

/** @param {{ origin: string, krnlOrigin: string, secrets: string[], enabled?: boolean }} settings
 *  `origin` is this stand-in's PUBLIC_ORIGIN, `krnlOrigin` KRNL_OS_ORIGIN, `secrets` KRNL_OS_SECRET. */
export function createStandin({ origin, krnlOrigin, secrets, enabled = true }) {
  const audience = `${origin}${PROVISION_PATH}`;
  const workspaces = new Map();
  const products = [];
  const tokens = [];
  // Enables KRNL OS ended by id (KOB-119), as `${workspaceId}:${enableId}`: none of them makes a token afterwards.
  const ended = new Set();
  const ENABLE_ID = /^[A-Za-z0-9_-]{16,100}$/;
  const standin = {
    origin,
    audience,
    enabled,
    secrets,
    /** Every request: { path, command, args, identity, status, authorization }. */
    calls: [],
    /** Return a Response (or 'drop' to fail like a dead connection) to answer instead of the real logic. */
    override: null,
    workspaces,
    products,
    tokens,
    ended,
    personalId: (email) => `ws_${sha(email.trim().toLowerCase()).slice(0, 32)}`,
    /** A workspace that these people (WorkOS user ids) own. */
    addWorkspace: (id, name, owners) => { workspaces.set(id, { id, name, owners: new Set(owners) }); return id; },
    addProduct: (workspaceId, name, slug, extra = {}) => { const p = { id: `prod_${randomBytes(6).toString('hex')}`, workspaceId, name, slug, createdAt: Date.now() + products.length, ...extra }; products.push(p); return p; },
    liveTokens: () => tokens.filter((t) => !t.revokedAt),
    handle,
  };

  const ensurePersonal = (who) => {
    const id = standin.personalId(who.email);
    if (!workspaces.has(id)) workspaces.set(id, { id, name: `${who.name.split(' ')[0]}'s workspace`, owners: new Set([who.sub]) });
    workspaces.get(id).owners.add(who.sub);
    return id;
  };
  const owned = (who, workspaceId) => {
    const w = workspaces.get(workspaceId);
    if (!w || !w.owners.has(who.sub)) refuse('forbidden', 'Insufficient permission', 403);
    return w;
  };
  const liveIn = (workspaceId) => products.filter((p) => p.workspaceId === workspaceId && !p.archived);
  // As what changed?'s held(): a product belongs to the KRNL OS project it names only while a token enable made for
  // that project on it is live.
  const held = (p) => !!p.krnlProject && tokens.some((t) => t.productId === p.id && t.krnlProject === p.krnlProject.id && !t.revokedAt);

  function list(who) {
    const personal = ensurePersonal(who);
    const mine = [...workspaces.values()].filter((w) => w.owners.has(who.sub))
      .sort((a, b) => Number(b.id === personal) - Number(a.id === personal) || a.name.localeCompare(b.name));
    return { workspaces: mine.map((w) => ({ id: w.id, name: w.name, products: liveIn(w.id).map((p) => ({ id: p.id, name: p.name, slug: p.slug, ...(held(p) ? { krnlProject: p.krnlProject } : {}) })) })) };
  }

  // As what changed?'s parseZone (lib/dates.ts): a place such as Asia/Kolkata, or UTC, spelt as the platform lists
  // it, with the renames ICU still reports by their old names. An offset or an abbreviation names none.
  const RENAMED = { 'asia/calcutta': 'Asia/Kolkata', 'asia/katmandu': 'Asia/Kathmandu', 'asia/rangoon': 'Asia/Yangon', 'asia/saigon': 'Asia/Ho_Chi_Minh', 'america/buenos_aires': 'America/Argentina/Buenos_Aires' };
  const listed = new Map([...Intl.supportedValuesOf('timeZone'), 'UTC'].map((name) => [name.toLowerCase(), name]));
  const parseZone = (value) => {
    if (typeof value !== 'string') return null;
    const name = value.trim();
    if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){1,2}$/.test(name) && name.toLowerCase() !== 'utc') return null;
    const zone = RENAMED[name.toLowerCase()] ?? listed.get(name.toLowerCase());
    if (zone) return zone;
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: name });
      return name;
    } catch {
      return null;
    }
  };

  function enable(who, input) {
    const a = only(input, ['workspaceId', 'krnlProject', 'productId', 'name', 'slug', 'timezone', 'enableId']);
    const project = only(a.krnlProject, ['id', 'name', 'url']);
    const krnlProject = { id: text200(project.id, 'krnlProject.id'), name: text200(project.name, 'krnlProject.name'), url: project.url };
    let urlOrigin = null;
    try { urlOrigin = new URL(krnlProject.url).origin; } catch { /* refused below */ }
    if (typeof krnlProject.url !== 'string' || krnlProject.url.length > 2000 || urlOrigin !== krnlOrigin) refuse('invalid_arguments', 'krnlProject.url: Use an address on KRNL OS', 400);
    const workspaceId = text200(a.workspaceId, 'workspaceId');
    const productId = a.productId === undefined ? undefined : text200(a.productId, 'productId');
    const name = a.name === undefined ? undefined : text200(a.name, 'name');
    if (a.slug !== undefined && (typeof a.slug !== 'string' || a.slug.length > 100)) refuse('invalid_arguments', 'slug: invalid', 400);
    // A zone is text of at most 100 characters; a new product is made in it if it names one, and in UTC if not (KOB-53).
    if (a.timezone !== undefined && (typeof a.timezone !== 'string' || a.timezone.length > 100)) refuse('invalid_arguments', 'timezone: invalid', 400);
    if (a.enableId !== undefined && (typeof a.enableId !== 'string' || !ENABLE_ID.test(a.enableId))) refuse('invalid_arguments', 'enableId: invalid', 400);
    ensurePersonal(who);
    owned(who, workspaceId);
    if (a.enableId && ended.has(`${workspaceId}:${a.enableId}`)) refuse('conflict', 'This enable was stopped before it finished. Press Enable again.', 409);
    const live = liveIn(workspaceId);
    // A project can hold several products (KOB-43): with productId, that one, and without, a new one. The others keep
    // their links and tokens.
    let product;
    if (productId) {
      product = live.find((p) => p.id === productId);
      if (!product) refuse('not_found', 'product not found', 404);
      if (product.krnlProject && product.krnlProject.id !== krnlProject.id && held(product)) refuse('conflict', 'This product is already linked to another KRNL OS project.', 409);
    } else {
      const wanted = a.slug ?? slugOf(name ?? krnlProject.name);
      if (!/^[a-z0-9][a-z0-9-]{1,70}$/.test(wanted) || RESERVED.has(wanted)) refuse('invalid_arguments', 'slug: This address is reserved', 400);
      const holder = products.find((p) => p.slug === wanted);
      // A retry of an enable that made this address (a lost answer, two presses at once) settles on that product.
      if (holder && holder.workspaceId === workspaceId && !holder.archived && holder.krnlProject?.id === krnlProject.id) product = holder;
      else if (holder) {
        const candidates = Array.from({ length: 49 }, (_, i) => `${wanted.slice(0, 71 - `-${i + 2}`.length).replace(/-+$/, '')}-${i + 2}`);
        const free = candidates.find((c) => !products.some((p) => p.slug === c));
        const who2 = holder.workspaceId === workspaceId ? 'is already used by another product in this workspace' : 'is taken by another workspace';
        refuse('conflict', `The address "${wanted}" ${who2}.${free ? ` Try "${free}".` : ''}`, 400);
      } else {
        product = { id: `prod_${randomBytes(6).toString('hex')}`, workspaceId, name: name ?? krnlProject.name, slug: wanted, timezone: (a.timezone === undefined ? null : parseZone(a.timezone)) ?? 'UTC', createdAt: Date.now() + products.length };
        products.push(product);
      }
    }
    product.krnlProject = krnlProject;

    const made = { id: `tok_${randomBytes(6).toString('hex')}`, workspaceId, productId: product.id, token: `wc_${randomBytes(32).toString('hex')}`, name: `KRNL OS: ${krnlProject.name}`, krnlProject: krnlProject.id, revokedAt: null, ...(a.enableId ? { enableId: a.enableId } : {}) };
    for (const earlier of tokens.filter((t) => t.workspaceId === workspaceId && t.krnlProject === krnlProject.id && t.productId === product.id && !t.revokedAt)) earlier.revokedAt = Date.now();
    tokens.push(made);
    return { productId: product.id, name: product.name, slug: product.slug, publicUrl: `${origin}/${product.slug}`, token: made.token, tokenId: made.id };
  }

  function revoke(who, input) {
    const a = only(input, ['workspaceId', 'token', 'enableId']);
    const workspaceId = text200(a.workspaceId, 'workspaceId');
    // By enableId instead of a token (KOB-119): that enable ends, and its token, if it made one, is revoked.
    if (a.enableId !== undefined) {
      if (a.token !== undefined || typeof a.enableId !== 'string' || !ENABLE_ID.test(a.enableId)) refuse('invalid_arguments', 'enableId: invalid', 400);
      ensurePersonal(who);
      owned(who, workspaceId);
      ended.add(`${workspaceId}:${a.enableId}`);
      const live = tokens.filter((t) => t.workspaceId === workspaceId && t.enableId === a.enableId && !t.revokedAt);
      for (const t of live) t.revokedAt = Date.now();
      return { revoked: live.length > 0 };
    }
    if (typeof a.token !== 'string' || a.token.length > 200) refuse('invalid_arguments', 'token: invalid', 400);
    ensurePersonal(who);
    owned(who, workspaceId);
    if (!/^wc_[0-9a-f]{64}$/.test(a.token)) return { revoked: false };
    const row = tokens.find((t) => t.token === a.token && t.workspaceId === workspaceId);
    if (!row || row.revokedAt) return { revoked: false };
    row.revokedAt = Date.now();
    return { revoked: true };
  }

  function provision(who, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) refuse('invalid_arguments', 'Expected a command envelope', 400);
    const { command, args = {} } = body;
    if (!args || typeof args !== 'object' || Array.isArray(args)) refuse('invalid_arguments', 'Command arguments must be an object', 400);
    if (command === 'products.list') return list(who);
    if (command === 'product.enable') return enable(who, args);
    if (command === 'token.revoke') return revoke(who, args);
    return refuse('unknown_command', 'Unknown command', 400);
  }

  /** The route a product token uses. Enough of workspace.get for the Releases screens to open. */
  function productRoute(request, body) {
    const token = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const row = tokens.find((t) => t.token === token);
    if (!row) refuse('unauthorized', 'Invalid API token', 401);
    if (row.revokedAt) refuse('unauthorized', 'Token revoked', 401);
    if (body?.productId !== row.productId) refuse('forbidden', 'Product mismatch', 403);
    const product = products.find((p) => p.id === row.productId);
    return { products: [{ id: product.id, name: product.name, slug: product.slug, timezone: product.timezone ?? 'UTC', autoPublishOnDeploy: false }], entries: [], releases: [], destinations: [], deliveries: [], audiences: [] };
  }

  async function handle(request) {
    const url = new URL(request.url);
    const raw = await request.text();
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = undefined; }
    const record = { path: url.pathname, method: request.method, command: body?.command, args: body?.args, maxRole: body?.maxRole, actor: body?.actor, authorization: request.headers.get('authorization'), identity: null, status: 0 };
    standin.calls.push(record);
    const send = (status, json) => { record.status = status; return Response.json(json, { status, headers: { 'cache-control': 'no-store' } }); };
    try {
      if (standin.override) {
        const replaced = await standin.override(record, request);
        if (replaced === 'drop') throw new TypeError('fetch failed');
        if (replaced) { record.status = replaced.status; return replaced; }
      }
      if (request.method !== 'POST') return send(405, { ok: false, error: { code: 'method', message: 'Method not allowed' } });
      if (url.pathname === PROVISION_PATH) {
        if (!standin.enabled) refuse('not_found', 'Not found', 404);
        const who = assertionIdentity(request.headers.get('authorization'), { krnlOrigin, audience, secrets: standin.secrets });
        record.identity = who;
        return send(200, { ok: true, data: provision(who, body) });
      }
      if (url.pathname === '/api/integration/krnl') return send(200, { ok: true, data: productRoute(request, body) });
      return send(404, { ok: false, error: { code: 'not_found', message: 'No such route' } });
    } catch (error) {
      if (error instanceof Refusal) return send(error.status, { ok: false, error: { code: error.code, message: error.message } });
      throw error;
    }
  }
  return standin;
}
