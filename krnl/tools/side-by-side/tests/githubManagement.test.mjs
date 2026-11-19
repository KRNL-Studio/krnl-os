import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../githubManagement.mjs';

const outputs = {
  gmProject: 'owned-project', gmKey: { id: 'owner-key-id', key: 'owner-key' },
  gmTrue: { project: 'Github management', noRepository: true },
  gmFalse: { project: 'Github management', noRepository: false },
  gmRoom: { id: 'room-id', display: 'ROOM' }, gmMember: { me: { _id: 'guest-member' } },
  gmMemberKey: { id: 'member-key-id', key: 'member-key' },
  gmAdmin: { project: 'Github management', noRepository: false },
};

function defined(value) {
  assert.notEqual(value, undefined, 'fixture dependency is missing');
  if (value && typeof value === 'object') for (const v of Object.values(value)) defined(v);
}
function replay() {
  const state = { ws: 'workspace', away: 'foreign-project', caller: { name: 'Guest', email: 'fixture@example.test' } };
  const calls = [];
  for (const [kind, path, make, keep, pick, who] of steps) {
    const args = make(state);
    defined(args);
    calls.push({ kind, path, args, keep, who });
    if (keep) {
      // Match run.mjs: agent pick receives the HTTP body, app pick receives its value.
      const value = kind === 'agent' ? { result: outputs[keep] } : outputs[keep] ?? 'user-id';
      state[keep] = pick ? pick(value, state) : value;
      defined(state[keep]);
    }
  }
  return { calls, state };
}

test('actual fixture dependencies and HTTP kept values replay without lost fields', () => {
  const { calls, state } = replay();
  assert.deepEqual(state.gmTrue, outputs.gmTrue);
  assert.deepEqual(state.gmFalse, outputs.gmFalse);
  assert.deepEqual(state.gmAdmin, outputs.gmAdmin);
  assert.equal(state.gmMember, 'guest-member');
  assert.equal(calls.find((s) => s.path === 'members:setRole').args.memberId, 'guest-member');
  for (const c of calls.filter((s) => s.kind === 'agent')) {
    assert.equal(c.args.agent, c.args.key === 'owner-key' ? 'codex@gm' : 'codex@gmpeer');
    assert.ok(['owner-key', 'member-key'].includes(c.args.key));
  }
  const memberCalls = calls.filter((s) => s.kind === 'agent' && s.args.key === 'member-key');
  assert.equal(memberCalls.length, 2);
  assert.equal(memberCalls[0].args.args.no_repository, false);
  assert.equal(memberCalls[1].args.args.no_repository, true);
});

test('owned normal and refusal cases stay comparable and short actors fit default prefix', () => {
  const { calls } = replay();
  const aliases = new Set(calls.map((s) => s.who).filter(Boolean));
  assert.deepEqual([...aliases].sort(), ['g', 'o']);
  for (const alias of aliases) assert.ok(19 + alias.length <= 20);
  const app = calls.filter((s) => s.path === 'github:setNoRepository' && !s.who);
  assert.deepEqual(app.slice(0, 4).map((s) => s.args.noRepository), [true, true, false, false]);
  assert.ok(calls.some((s) => s.kind === 'agent' && s.args.args.project === 'foreign-project'));
  assert.ok(calls.some((s) => s.kind === 'agent' && s.args.args.no_repository === null));
  assert.ok(calls.some((s) => s.path === 'github:setNoRepository' && s.args.extra === 1));
  assert.ok(calls.some((s) => s.who === 'g' && s.path === 'github:setNoRepository'));
  assert.ok(calls.some((s) => s.who === 'o' && s.path === 'github:setNoRepository'));
  assert.ok(calls.every((s) => !/github:(linkRepo|connectUrl|importIssues)|releaseFeeds:/.test(s.path)));
});

test('missing keys and wrapped profile results break actual downstream dependencies', () => {
  const project = steps.find((s) => s[3] === 'gmTrue')[2];
  assert.throws(() => defined(project({ gmProject: 'project', gmKey: { result: outputs.gmKey } })), /dependency/);
  const member = steps.find((s) => s[1] === 'members:setRole')[2];
  assert.throws(() => defined(member({})), /dependency/);
});
