// One round trip between KRNL OS's real provisioning client (hub/convex/lib/provision.ts: the assertion it signs, the
// call it makes, how it reads the answer) and what changed?'s real provisioning route, commands and database
// (an in-process Postgres, PGlite). Nothing is stood in on either side except the network hop: the client's `fetch`
// hands the request straight to the route's handler.
//
//   WHAT_CHANGED_CHECKOUT=/path/to/what-changed node .claude/skills/verify/features/releases/provision-roundtrip.mjs
//
// The checkout is the what changed? repository at main (the provisioning route is there from PR 19) with its dependencies
// installed. Run it from that checkout's directory: it uses that checkout's test harness and its TypeScript.
// It prints one line per step and exits 1 on the first thing that is not as KRNL OS expects. See features/releases.md.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const checkout = path.resolve(process.env.WHAT_CHANGED_CHECKOUT ?? '');
if (!process.env.WHAT_CHANGED_CHECKOUT) throw new Error('Set WHAT_CHANGED_CHECKOUT to a what changed? checkout (main) with its dependencies installed');
const hub = path.resolve(import.meta.dirname, '../../../../../hub');
const load = (file) => import(pathToFileURL(file).href);

// The harness registers the module hooks that let Node read the TypeScript on both sides.
const { testDb } = await load(path.join(checkout, 'tests/helpers/backend-fixture.mjs'));
const CHANGES = 'https://changes.example';
const OS = 'https://os.example.com';
const SECRET = randomBytes(32).toString('hex');
await testDb();
Object.assign(globalThis.__backendTestEnv, { ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), PUBLIC_ORIGIN: CHANGES });
Object.assign(process.env, { KRNL_OS_ORIGIN: OS, KRNL_OS_SECRET: SECRET, PUBLIC_ORIGIN: CHANGES });

const route = await load(path.join(checkout, 'app/api/integration/krnl/provision/route.ts'));
const product = await load(path.join(checkout, 'app/api/integration/krnl/route.ts'));
const krnl = await load(path.join(hub, 'convex/lib/provision.ts'));

// The network hop: KRNL OS's request goes to what changed?'s handler, and nowhere else.
const seen = [];
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin !== CHANGES || url.pathname !== krnl.PROVISION_PATH) throw new TypeError(`closed: ${request.method} ${request.url}`);
  seen.push({ authorization: request.headers.get('authorization'), redirect: request.redirect, cache: request.cache });
  return route.POST(request);
};

const p = { origin: CHANGES, issuer: OS, secret: SECRET };
const asha = { sub: 'user_01ASHA', email: 'asha@example.com', name: 'Asha Rao', emailVerified: true };
const olu = { sub: 'user_01OLU', email: 'olu@example.com', name: 'Olu Other', emailVerified: true };
const project = { id: 'proj_launch', name: 'Launch', url: `${OS}/w/ws1/p/proj_launch/releases` };
const step = (text) => console.log(`ok  ${text}`);
const ask = (who, command, args) => krnl.provisionCall(p, who, command, args);
const useToken = async (token, productId) => {
  const response = await product.POST(new Request(`${CHANGES}/api/integration/krnl`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'workspace.get', productId, maxRole: 'publisher', args: {} }),
  }));
  return { status: response.status, body: await response.json() };
};
const failure = async (promise) => { try { await promise; } catch (e) { return e; } throw new Error('expected a failure'); };

// 1. The first call makes the person's own workspace; KRNL OS reads the list.
const listed = krnl.parseWorkspaces(await ask(asha, 'products.list', {}));
assert.equal(listed.length, 1);
assert.deepEqual(listed[0].products, []);
assert.ok(seen[0].authorization?.startsWith('KRNL ') && seen[0].redirect === 'error' && seen[0].cache === 'no-store');
step(`products.list: ${listed.length} workspace, read by KRNL OS`);

// 2. Enable makes a product and a token, and KRNL OS reads both.
const home = listed[0].id;
const first = krnl.parseEnabled(await ask(asha, 'product.enable', { workspaceId: home, krnlProject: project, slug: 'launch' }));
assert.equal(first.slug, 'launch');
assert.match(first.token, /^wc_[0-9a-f]{64}$/);
step(`product.enable: product ${first.productId}, token ${first.tokenId}`);

// 3. The token works for the product, and only for it.
const used = await useToken(first.token, first.productId);
assert.equal(used.status, 200, JSON.stringify(used.body));
assert.equal(used.body.ok, true);
step('the new token opens the product through /api/integration/krnl');

// 4. Enabling again returns the same product with a new token, and the old one stops working.
const second = krnl.parseEnabled(await ask(asha, 'product.enable', { workspaceId: home, krnlProject: project, slug: 'launch' }));
assert.equal(second.productId, first.productId);
assert.notEqual(second.tokenId, first.tokenId);
assert.equal((await useToken(first.token, first.productId)).status, 401);
assert.equal((await useToken(second.token, first.productId)).status, 200);
step('enabling again: same product, new token, the old token is revoked by what changed?');

// 5. Another person cannot revoke it, or enable into this workspace. KRNL OS says so in its own words.
const stranger = await failure(ask(olu, 'token.revoke', { workspaceId: home, token: second.token }));
assert.ok(stranger instanceof krnl.ProvisionError);
assert.equal(krnl.describe(stranger, 'token.revoke').data.code, 'not_owner');
assert.equal((await useToken(second.token, first.productId)).status, 200);
step('a person who does not own the workspace is refused (not_owner), and the token still works');

// 6. A taken address gives KOB-45's sentence, which KRNL OS turns into its own message and a suggestion.
const oluHome = krnl.parseWorkspaces(await ask(olu, 'products.list', {}))[0].id;
const taken = await failure(ask(olu, 'product.enable', { workspaceId: oluHome, krnlProject: { ...project, id: 'proj_other' }, slug: 'launch' }));
const said = krnl.describe(taken, 'product.enable').data;
assert.equal(said.code, 'address_taken');
assert.equal(said.suggestion, 'launch-2');
assert.ok(!said.message.includes('proj_') && !said.message.includes('ws_'));
step(`a taken address: ${said.message}`);

// 7. Revoke: true once, then false (already not live). Afterwards the token no longer opens the product.
assert.equal(krnl.parseRevoked(await ask(asha, 'token.revoke', { workspaceId: home, token: second.token })), true);
assert.equal((await useToken(second.token, first.productId)).status, 401);
assert.equal(krnl.parseRevoked(await ask(asha, 'token.revoke', { workspaceId: home, token: second.token })), false);
step('token.revoke: true, the token stops working, and a second revoke says false');

// 8. KOB-119: an enable whose answer KRNL OS never read is ended by its id. Its token is revoked, and a late enable
//    with the same id makes nothing.
const enableId = randomBytes(16).toString('hex');
const lost = krnl.parseEnabled(await ask(asha, 'product.enable', { workspaceId: home, krnlProject: project, slug: 'launch', enableId }));
assert.equal((await useToken(lost.token, lost.productId)).status, 200);
assert.equal(krnl.parseRevoked(await ask(asha, 'token.revoke', { workspaceId: home, enableId })), true);
assert.equal((await useToken(lost.token, lost.productId)).status, 401);
const late = await failure(ask(asha, 'product.enable', { workspaceId: home, krnlProject: project, slug: 'launch', enableId }));
assert.ok(late instanceof krnl.ProvisionError && late.status === 409, String(late));
assert.equal(krnl.parseRevoked(await ask(asha, 'token.revoke', { workspaceId: home, enableId })), false);
step('an enable ended by its id: its token stops working, a late enable with that id is refused, and ending it again says false');

// 9. A wrong shared secret is a 401 that KRNL OS reports as a setup problem, without what changed?'s words.
const wrong = await failure(krnl.provisionCall({ ...p, secret: randomBytes(32).toString('hex') }, asha, 'products.list', {}));
assert.equal(krnl.describe(wrong, 'products.list').data.code, 'provision_rejected');
assert.ok(!krnl.describe(wrong, 'products.list').data.message.includes('Invalid KRNL assertion'));
step('a wrong shared secret is refused (provision_rejected)');

// 10. Rotation: what changed? lists a new secret first and the old one second, and KRNL OS still signs with the old one.
const NEXT = randomBytes(32).toString('hex');
process.env.KRNL_OS_SECRET = `${NEXT},${SECRET}`;
krnl.parseWorkspaces(await ask(asha, 'products.list', {}));
step('during a rotation the old secret is still accepted');

console.log('round trip complete');
