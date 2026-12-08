// Dev mode passes the core signs, checked by the verifier an app runs: packages/devmode's passVerifier (jose,
// ES256 only, its required claims), against the key set the core serves at /.well-known/devmode-jwks.json.
// hub/tests/devmode-pass.test.ts holds the TS signer to the same verifier. Only what every version of the
// package returns is compared: the member, the site and when the pass stops working.
//
// It starts krnl-serve, so it runs when KRNL_SERVE names one (the side-by-side job builds it and sets it), and
// it needs packages/devmode's dependencies installed (`npm ci --omit=dev` there).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const SERVE = process.env.KRNL_SERVE;
const ISSUER = 'https://os.krnl.test';
const APP = 'https://app.example.com';
/** The profile's key, the same across the restarts below. */
const KEY_HEX = crypto.randomBytes(32).toString('hex');

const keyNamed = (kid) => ({ ...crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), kid });
const kidOf = (token) => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).kid;

/** krnl-serve on the profile in `dir`, signing with `keys` (none when null), until `stop`. */
function serve(dir, keys) {
  const child = spawn(path.resolve(SERVE), ['--db', path.join(dir, 'krnl.db'), '--key-hex', KEY_HEX, '--name', 'Pass Tester', '--email', 'tester@example.com'], {
    env: { ...process.env, ATLAS_DEVMODE_KEYS: keys ? JSON.stringify({ keys }) : '', ATLAS_PUBLIC_URL: ISSUER },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  const stop = () =>
    new Promise((done) => {
      if (child.exitCode !== null || child.signalCode !== null) return done();
      child.once('exit', () => done());
      child.kill('SIGTERM');
    });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (line) resolve({ ...JSON.parse(line), stop });
    });
    child.on('error', reject);
    child.on('exit', (code) => reject(new Error(`krnl-serve exited (${code}) before it listened:\n${err.slice(-2000)}`)));
  });
}

async function rpc(core, kind, fn, args) {
  const res = await fetch(`${core.url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${core.token}` },
    body: JSON.stringify({ calls: [{ kind, path: fn, args }] }),
  });
  const [answer] = (await res.json()).results;
  assert.equal(answer.status, 'success', `${fn}: ${JSON.stringify(answer)}`);
  return answer.value;
}

/** The frame's "pass" call, as src/devmode/embed/frame.ts makes it. */
async function pass(core, bearer) {
  const res = await fetch(`${core.url}/api/devmode/call`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    body: JSON.stringify({ origin: APP, action: 'pass', args: {} }),
  });
  return { status: res.status, ...(await res.json()) };
}

test('the core signs passes @krnl/devmode accepts, through a key rotation, and its own key once none are set', { skip: !SERVE && 'KRNL_SERVE names no krnl-serve' }, async () => {
  const { passVerifier } = await import('../../../../packages/devmode/src/pass.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-devmode-pass-'));
  const A = keyNamed('a-2026-10');
  const B = keyNamed('b-2027-01');
  let core = await serve(dir, [A]);
  try {
    await rpc(core, 'mutation', 'users:ensure', {});
    const ws = await rpc(core, 'mutation', 'workspaces:create', { name: 'KRNL' });
    const member = (await rpc(core, 'query', 'workspaces:get', { workspaceId: ws })).me._id;
    const project = await rpc(core, 'mutation', 'projects:create', { workspaceId: ws, name: 'ResumeGuru' });
    const site = await rpc(core, 'mutation', 'devmode:saveSite', { projectId: project, name: 'ResumeGuru app', origins: [APP] });
    const bearer = await rpc(core, 'mutation', 'devmode:connect', { siteId: site, origin: APP });
    assert.equal(await rpc(core, 'query', 'devmode:signing', {}), true);

    /** The app's verifier, reading the key set this core serves now. */
    const verifier = (check = {}) => passVerifier({ krnl: { issuer: ISSUER, jwksUrl: `${core.url}/.well-known/devmode-jwks.json` }, origin: APP, site, ...check });
    const accepted = async (token, check) => {
      const p = await verifier(check)(token);
      return p && { member: p.member, site: p.site, expiresAt: p.expiresAt };
    };
    const expected = (p) => ({ member, site, expiresAt: new Date(p.expiresAt) });

    const first = (await pass(core, bearer)).result;
    assert.equal(kidOf(first.token), 'a-2026-10');
    assert.deepEqual(await accepted(first.token), expected(first));
    // Not for another origin of the app, nor for another site.
    assert.equal(await accepted(first.token, { origin: 'http://localhost:5173' }), null);
    assert.equal(await accepted(first.token, { site: 'another-site' }), null);

    // Rotated: B signs, and A is still served, so passes already out keep working.
    await core.stop();
    core = await serve(dir, [B, A]);
    const next = (await pass(core, bearer)).result;
    assert.equal(kidOf(next.token), 'b-2027-01');
    assert.deepEqual(await accepted(next.token), expected(next));
    assert.deepEqual(await accepted(first.token), expected(first));

    // A dropped: its passes are refused, B's are not.
    await core.stop();
    core = await serve(dir, [B]);
    assert.equal(await accepted(first.token), null);
    assert.deepEqual(await accepted(next.token), expected(next));

    // No keys set: a local core, as here, signs with its own key, made once and kept in the profile. B's passes
    // are refused, since B is no longer served. (A hosted core makes none: krnl-api's devmode_http tests.)
    await core.stop();
    core = await serve(dir, null);
    assert.equal(await rpc(core, 'query', 'devmode:signing', {}), true);
    const own = await (await fetch(`${core.url}/.well-known/devmode-jwks.json`)).json();
    assert.equal(own.keys.length, 1);
    assert.match(own.keys[0].kid, /^local-/);
    assert.equal(own.keys[0].d, undefined);
    const local = await pass(core, bearer);
    assert.equal(local.status, 200);
    assert.equal(kidOf(local.result.token), own.keys[0].kid);
    assert.deepEqual(await accepted(local.result.token), expected(local.result));
    assert.equal(await accepted(next.token), null);

    // The same key after a restart, so its passes keep working.
    await core.stop();
    core = await serve(dir, null);
    assert.deepEqual(await (await fetch(`${core.url}/.well-known/devmode-jwks.json`)).json(), own);
    assert.deepEqual(await accepted(local.result.token), expected(local.result));
  } finally {
    await core.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
