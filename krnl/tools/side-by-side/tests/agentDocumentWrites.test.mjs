import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../agentDocumentWrites.mjs';
import { missing } from '../lib.mjs';

const results = {
  dwMade: { id: 'page', documentId: 'page', created: true, revision: 1, baseVersion: 1 },
  dwRead: { id: 'page', revision: 1, baseVersion: 1, blocks: ['original'] },
  dwAppended: { id: 'page', documentId: 'page', created: false, revision: 2, baseVersion: 2 },
  dwRestored: { id: 'page', documentId: 'page', created: false, revision: 3, baseVersion: 3 },
  dwRestoredRead: { id: 'page', revision: 3, baseVersion: 3, blocks: ['original'] },
  dwReplaced: { id: 'page', documentId: 'page', created: false, revision: 4, baseVersion: 4 },
  dwReplacedRead: { id: 'page', revision: 4, baseVersion: 4, markdown: 'Replacement\n' },
  dwCode: { id: 'page', documentId: 'page', created: false, revision: 5, baseVersion: 5 },
  dwDuplicate: { id: 'duplicate', documentId: 'duplicate', created: true, revision: 1, baseVersion: 1 },
};
const initial = () => ({ ws: 'workspace', dwProject: 'project', dwFolder: 'folder', dwKey: { key: 'fixture-key', id: 'key-id' }, dwViewKey: { key: 'viewer-key', id: 'viewer-id' } });
function defined(value) {
  assert.notEqual(value, undefined, 'a dependent value must not disappear in JSON serialisation');
  if (value && typeof value === 'object') for (const v of Object.values(value)) defined(v);
}

test('actual rich steps unwrap every kept HTTP result and carry IDs and current guards', () => {
  const state = initial();
  const kept = [];
  const viewed = [];
  for (const [kind, path, makeArgs, keep, pick] of steps) {
    if (kind !== 'agent') continue;
    const raw = makeArgs(state);
    defined(raw);
    const request = JSON.parse(JSON.stringify(raw));
    // Every call is the writer's, except the view-only key's, which keep nothing.
    if (request.agent === 'doc-viewer@rog') {
      assert.equal(request.key, 'viewer-key');
      assert.equal(keep, undefined);
      viewed.push(path);
    } else {
      assert.equal(request.key, 'fixture-key');
      assert.equal(request.agent, 'doc-writes@rog');
    }
    if (Object.hasOwn(request.args, 'id') && request.args.id !== missing(10005)) assert.equal(request.args.id, 'page');
    if (keep === 'dwRestored') {
      assert.equal(request.args.revision, 1);
      assert.equal(request.args.expectedRevision, 2);
      assert.equal(request.args.baseVersion, 2);
    }
    if (keep === 'dwReplaced') assert.equal(request.args.expectedRevision, 3);
    if (request.args.markdown === 'Stale revision') assert.equal(request.args.expectedRevision, 1);
    if (request.args.markdown === 'Stale version') assert.equal(request.args.baseVersion, 1);
    if (keep) {
      assert.equal(typeof pick, 'function');
      state[keep] = pick({ result: results[keep] }, state);
      assert.deepEqual(state[keep], results[keep]);
      kept.push(keep);
    }
  }
  assert.deepEqual(kept.sort(), Object.keys(results).sort());
  assert.deepEqual(viewed, ['agentApi:doc_write', 'agentApi:doc_restore', 'agentApi:doc_write']);
  assert.equal(state.dwDuplicate.id, 'duplicate');
  assert.deepEqual(state.dwRestoredRead.blocks, state.dwRead.blocks);
});

test('fixture dependency checks reject a kept envelope or absent guards before JSON drops them', () => {
  const restore = steps.find((step) => step[3] === 'dwRestored');
  assert.throws(() => defined(restore[2]({ ...initial(), dwMade: { result: results.dwMade }, dwAppended: results.dwAppended })), /must not disappear/);
  assert.throws(() => defined(restore[2]({ ...initial(), dwMade: results.dwMade, dwAppended: { id: 'page' } })), /must not disappear/);
});
