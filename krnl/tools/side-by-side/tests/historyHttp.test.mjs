import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../historyHttp.mjs';

const KEYS = { hk: { id: 'cli-key-id', key: 'atlas_cli' }, gone: { id: 'old-key-id', key: 'atlas_old' } };

/** The requests the script sends, with each kept key answered from `keys`. A request that would
 *  send `undefined` (a key lost on the way) fails here, before it could fail alike on both sides. */
function replay(keys = KEYS) {
  const state = { ws: 'workspace' };
  const sent = [];
  for (const [kind, path, makeArgs, keep, pick] of steps) {
    const args = makeArgs(state);
    if (kind === 'http') {
      const req = typeof args === 'string' ? { url: args } : args;
      assert.doesNotMatch(JSON.stringify(req), /undefined/, `${path}: a request must not send a lost value`);
      sent.push({ path, ...req });
    } else {
      assert.doesNotMatch(JSON.stringify(args), /undefined/);
      if (path === 'keys:revoke') assert.deepEqual(args, { keyId: 'old-key-id' });
    }
    if (keep) state[keep] = pick ? pick(keys[keep], state) : keys[keep];
  }
  return sent;
}

test('the route is sent the kept key, the revoked one, others and none, and only to its own paths', () => {
  const sent = replay();
  const auth = (a) => sent.filter((r) => r.headers?.authorization === a).length;
  assert.equal(auth('Bearer atlas_old'), 2);
  assert.ok(auth('Bearer atlas_cli') > 20);
  assert.equal(auth('bEaReR  atlas_cli'), 1);
  assert.equal(sent.filter((r) => r.headers && !('authorization' in r.headers)).length, 1);
  assert.ok(sent.every((r) => r.url.startsWith('/api/history')));
  assert.ok(sent.every((r) => r.path === 'history:ingestWithKey' || r.path === 'history:labelOp'));
  assert.ok(sent.every((r) => !r.signIn));
  // A body is text: JSON as written, or what is not JSON on purpose.
  for (const r of sent.filter((r) => r.method === 'POST')) assert.equal(typeof r.body, 'string');
  assert.deepEqual(JSON.parse(sent.find((r) => r.body?.includes('$id')).body), { sessions: [{ $id: 1 }] });
});

test('a lost key is caught before it is sent', () => {
  assert.throws(() => replay({ ...KEYS, hk: {} }), /lost value/);
  assert.throws(() => replay({ ...KEYS, gone: { id: 'old-key-id' } }), /lost value/);
});
