import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../githubIssueLinks.mjs';

function defined(value) {
  assert.notEqual(value, undefined, 'a fixture dependency must survive JSON serialisation');
  if (value && typeof value === 'object') for (const child of Object.values(value)) defined(child);
}

function replay(results = {}) {
  const state = {
    ws: 'workspace', project: 'project', me: 'owner', i1: 'issue', far: 'foreign-issue',
    caller: { name: 'Reader', email: 'fixture@example.test' },
  };
  const answers = {
    'signedIn:gl': null, glCode: { display: 'room-code' }, glMember: { me: { _id: 'reader' } },
    glFolder: 'folder', glIssue: { id: 'filed-issue' }, ...results,
  };
  const calls = [];
  for (const [kind, path, makeArgs, keep, pick, who] of steps) {
    const args = makeArgs(state);
    defined(args);
    calls.push({ kind, path, args, who });
    if (keep) state[keep] = pick ? pick(answers[keep], state) : answers[keep];
  }
  return calls;
}

test('public fixture replays supported setup and keeps membership, issue and room results', () => {
  const calls = replay();
  assert.deepEqual(calls.find((c) => c.path === 'rooms:enter').args, { code: 'room-code' });
  assert.deepEqual(calls.filter((c) => c.path === 'folders:setAccess').map((c) => c.args), [
    { folderId: 'folder', members: ['owner'] },
    { folderId: 'folder', members: ['owner', 'reader'] },
  ]);
  assert.deepEqual(calls.find((c) => c.path === 'members:remove').args, { memberId: 'reader' });
  const reads = calls.filter((c) => c.path === 'github:issueLinks');
  assert.equal(reads.length, 16);
  assert.ok(reads.some((c) => c.who === 'gl' && c.args.issueId === 'foreign-issue'));
  assert.equal(reads.filter((c) => c.who === 'gl' && c.args.issueId === 'filed-issue').length, 3);
  assert.ok(reads.every((c) => c.kind === 'query'));
  assert.ok(calls.every((c) => c.path === 'github:issueLinks' || !c.path.startsWith('github:')));
});

test('missing kept fixture values are caught before serialisation can discard them', () => {
  assert.throws(() => replay({ glIssue: {} }), /dependency/);
  assert.throws(() => replay({ glCode: {} }), /dependency/);
  assert.throws(() => replay({ glMember: { me: {} } }), /dependency/);
});
