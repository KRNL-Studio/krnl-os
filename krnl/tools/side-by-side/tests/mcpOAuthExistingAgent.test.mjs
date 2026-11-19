import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../mcpOAuthExistingAgent.mjs';

const PREFIX = 'sbsabcdefgh';
const DEVICE = 'oauth-lookup@rog';
const replies = {
  oeWorkspace: 'lookup-workspace',
  oeOwner: { me: { _id: 'lookup-owner', name: 'Lookup owner' } },
  oeAdminCode: { display: 'ABCD-EFGH', id: 'admin-code' },
  oeMemberCode: { display: 'JKLM-NPQR', id: 'member-code' },
  oeMember: { me: { _id: 'lookup-member' } },
  oeKey: { id: 'lookup-key-id', key: 'fixture-key' },
  oeHost: [{ id: 'lookup-host', name: DEVICE }],
  oeNamed: 'lookup-named',
  oeLong: 'lookup-long',
};

function defined(value) {
  assert.notEqual(value, undefined, 'a dependency must exist before JSON serialisation');
  if (value && typeof value === 'object') for (const child of Object.values(value)) defined(child);
}

test('actual existingAgent script replays every argument and keep without losing dependencies', () => {
  const state = { project: 'setup-project' };
  const aliases = new Set();
  const kept = [];
  const queries = [];
  const joins = [];
  for (const [kind, path, makeArgs, keep, pick, who] of steps) {
    if (who) {
      assert.match(who, /^[a-z]+$/);
      assert.ok(PREFIX.length + who.length <= 20);
      aliases.add(who);
    }
    const letters = PREFIX + (who ?? '');
    state.caller = { name: letters[0].toUpperCase() + letters.slice(1), email: `${letters}@atlas.test` };
    const raw = makeArgs(state);
    defined(raw);
    const request = JSON.parse(JSON.stringify(raw));
    if (path === 'rooms:enter') joins.push([who, request.code]);
    if (path === 'agentApi:checkin') {
      assert.equal(kind, 'agent');
      assert.deepEqual(request, { key: 'fixture-key', agent: DEVICE, args: {} });
    }
    if (path === 'agents:createAgent') {
      assert.equal(request.workspaceId, 'lookup-workspace');
      assert.equal(request.hostId, 'lookup-host');
    }
    if (path === 'keys:revoke') assert.deepEqual(request, { keyId: 'lookup-key-id' });
    if (path === 'members:remove') assert.ok(['lookup-named', 'lookup-member'].includes(request.memberId));
    if (path === 'mcpOAuth:existingAgent') {
      assert.equal(kind, 'query');
      assert.equal(keep, undefined, 'query results must be compared in full');
      assert.equal(pick, undefined);
      queries.push([who, request]);
    }
    if (keep) {
      assert.ok(!keep.startsWith('?'), 'implemented setup dependencies must succeed');
      const value = keep.startsWith('signedIn:') ? 'fixture-user' : structuredClone(replies[keep]);
      defined(value);
      const before = structuredClone(value);
      state[keep] = pick ? pick(value, state) : value;
      defined(state[keep]);
      assert.deepEqual(value, before, 'pick must not hide output differences');
      kept.push(keep);
    }
  }
  assert.deepEqual([...aliases].sort(), ['ea', 'em', 'eo', 'ez']);
  assert.deepEqual(joins, [['ea', 'ABCD-EFGH'], ['em', 'JKLM-NPQR']]);
  assert.deepEqual(kept.filter((name) => !name.startsWith('signedIn:')).sort(), Object.keys(replies).sort());
  assert.equal(state.oeOwnerName, 'Lookup owner');
  assert.ok(queries.some(([who, a]) => who === 'eo' && a.name === state.oeOwnerName));
  for (const who of ['eo', 'ea', 'em', 'ez']) {
    assert.ok(queries.some(([actor, a]) => actor === who && a.workspaceId === 'lookup-workspace' && a.name === 'Lookup Scout'));
  }
  assert.ok(queries.some(([, a]) => a.name === `\ufeff\u00a0 Lookup Scout\r\n`));
  assert.ok(queries.some(([, a]) => a.name === `${'a'.repeat(58)}😀suffix`));
  assert.ok(queries.some(([, a]) => a.workspaceId === 'setup-project'));
});

test('dependency checks catch an absent key, an agent HTTP envelope and a missing host before serialisation', () => {
  const checkin = steps.find((step) => step[1] === 'agentApi:checkin');
  assert.throws(() => defined(checkin[2]({ oeKey: {} })), /dependency must exist/);
  assert.throws(() => defined(checkin[2]({ oeKey: { result: replies.oeKey } })), /dependency must exist/);
  const create = steps.find((step) => step[3] === 'oeNamed');
  const host = steps.find((step) => step[3] === 'oeHost');
  const missingHost = host[4]([]);
  assert.throws(() => defined(create[2]({ oeWorkspace: replies.oeWorkspace, oeHost: missingHost })), /dependency must exist/);
});
