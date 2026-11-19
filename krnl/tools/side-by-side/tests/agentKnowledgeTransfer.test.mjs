import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../agentKnowledgeTransfer.mjs';

const boundary = '{"version":1,"stage":1,"cursor":null}';
const imported = { id: 'source', documentId: 'source', docId: 'source', changed: true, revision: 1, baseVersion: 1 };
const results = {
  ktProject: 'project', ktFolder: 'folder', ktKey: { id: 'key-id', key: 'fixture-key' },
  ktImported: imported,
  ktRepeated: { ...imported, changed: false },
  ktRead: { id: 'source', revision: 1, baseVersion: 1, markdown: 'First source\n' },
  ktManual: { id: 'source', documentId: 'source', created: false, revision: 2, baseVersion: 2 },
  ktAccepted: { ...imported, revision: 3, baseVersion: 3 },
  ktCurrent: { id: 'source', revision: 3, baseVersion: 3, blocks: [{ type: 'paragraph' }] },
  ktArchived: { ...imported, id: 'archived', documentId: 'archived', docId: 'archived' },
  ktUnfiled: { ...imported, id: 'unfiled', documentId: 'unfiled', docId: 'unfiled' },
  ktActive: { documents: [{ _id: 'unfiled' }, { _id: 'source' }], isDone: false, nextCursor: boundary },
  ktArchive: { documents: [{ _id: 'archived', archived: true }], isDone: true, nextCursor: null },
  ktFolderActive: { documents: [{ _id: 'source' }], isDone: false, nextCursor: boundary },
  ktFolderArchive: { documents: [{ _id: 'archived', archived: true }], isDone: true, nextCursor: null },
};
function defined(value) {
  assert.notEqual(value, undefined, 'a dependency must not disappear during JSON serialisation');
  if (value && typeof value === 'object') for (const v of Object.values(value)) defined(v);
}
function replay() {
  const state = { ws: 'workspace', ws2: 'foreign-workspace' };
  const calls = [];
  for (const [kind, path, args, keep, pick] of steps) {
    const raw = args(state);
    defined(raw);
    calls.push({ kind, path, keep, args: raw });
    if (kind === 'agent') {
      assert.equal(raw.key, 'fixture-key');
      assert.equal(raw.agent, 'knowledge-transfer@rog');
      if (keep) {
        assert.equal(typeof pick, 'function');
        state[keep] = pick({ result: results[keep] }, state);
        assert.deepEqual(state[keep], results[keep]);
        assert.equal(Object.hasOwn(state[keep], 'result'), false);
      }
    } else if (keep) state[keep] = results[keep];
  }
  return { state, calls };
}

test('actual fixture steps unwrap every kept HTTP body and carry the exact import guards', () => {
  const { calls, state } = replay();
  const kept = calls.filter((c) => c.kind === 'agent' && c.keep);
  assert.equal(kept.length, 12);
  const accepted = calls.find((c) => c.keep === 'ktAccepted').args.args;
  assert.equal(accepted.sourceId, 'device-transfer:source');
  assert.equal(accepted.project, 'project');
  assert.equal(accepted.folder, 'folder');
  assert.equal(accepted.expectedRevision, 2);
  assert.equal(accepted.baseVersion, 2);
  assert.equal(accepted.sourceHash, 'v2');
  const stale = calls.find((c) => c.path === 'agentApi:knowledge_import' && c.args.args.baseVersion === 1);
  assert.equal(stale.args.args.expectedRevision, 1);
  assert.equal(calls.find((c) => c.keep === 'ktCurrent').args.args.id, 'source');
  assert.equal(calls.find((c) => c.path === 'docs:update').args.docId, 'archived');
  assert.equal(state.ktRepeated.changed, false);
});

test('owned export scope replays the real cursor and retains complete cursor outputs', () => {
  const { calls, state } = replay();
  for (const keep of ['ktActive', 'ktArchive', 'ktFolderActive', 'ktFolderArchive']) {
    const request = calls.find((c) => c.keep === keep).args.args;
    assert.equal(request.project, 'project');
    assert.equal(request.limit, 10);
  }
  assert.equal(calls.find((c) => c.keep === 'ktArchive').args.args.cursor, state.ktActive.nextCursor);
  assert.equal(calls.find((c) => c.keep === 'ktFolderArchive').args.args.cursor, state.ktFolderActive.nextCursor);
  assert.equal(calls.find((c) => c.keep === 'ktFolderArchive').args.args.folder, 'folder');
  assert.equal(state.ktActive.nextCursor, boundary);
  assert.deepEqual(JSON.parse(state.ktActive.nextCursor), { version: 1, stage: 1, cursor: null });
  assert.equal(state.ktArchive.nextCursor, null);
  assert.equal(state.ktArchive.isDone, true);
  assert.ok(calls.some((c) => c.path === 'agentApi:knowledge_export' && c.args.args.limit === 50));
});

test('wrapped or missing guards and cursors are detected before JSON serialisation hides them', () => {
  const state = { ws: 'workspace', ws2: 'foreign-workspace', ...results };
  const accepted = steps.find((s) => s[3] === 'ktAccepted')[2];
  const archive = steps.find((s) => s[3] === 'ktArchive')[2];
  const current = steps.find((s) => s[3] === 'ktCurrent')[2];
  for (const broken of [{ result: results.ktManual }, { id: 'source' }, { revision: 2 }]) {
    assert.throws(() => defined(accepted({ ...state, ktManual: broken })), /dependency/);
  }
  assert.throws(() => defined(archive({ ...state, ktActive: { result: results.ktActive } })), /dependency/);
  assert.throws(() => defined(archive({ ...state, ktActive: { documents: [] } })), /dependency/);
  assert.throws(() => defined(current({ ...state, ktAccepted: { result: results.ktAccepted } })), /dependency/);
});
