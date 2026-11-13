import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../knowledgeRestore.mjs';

test('restore fixture carries result IDs and revision guards through agent envelopes', () => {
  const state = {
    ws: 'workspace', restoreProject: 'project', restoreFolder: 'folder',
    restoreKeyResult: { key: 'fixture-key', id: 'key-id' },
    restoreForeignWorkspace: 'foreign-workspace', restoreForeignPage: 'foreign-page',
  };
  const results = {
    restoreParent: { documentId: 'parent', revision: 1, baseVersion: 2 },
    restorePage: { documentId: 'page', revision: 3, baseVersion: 4 },
    restoreLinked: { documentId: 'page', revision: 5, baseVersion: 6 },
    restoreUpdated: { documentId: 'page', revision: 7, baseVersion: 8 },
  };
  let stale = 0;
  let reads = 0;
  for (const [kind, path, makeArgs, keep, pick] of steps) {
    if (kind !== 'agent') continue;
    // The runner serialises arguments and passes the HTTP body, { result }, to pick.
    const request = JSON.parse(JSON.stringify(makeArgs(state)));
    if (path === 'agentApi:doc_read') {
      assert.equal(request.args.id, 'page');
      reads++;
    }
    if (keep === 'restorePage') assert.equal(request.args.document.parentId, 'parent');
    if (keep === 'restoreLinked' || keep === 'restoreUpdated') {
      assert.equal(request.args.idMap.archivePage, 'page');
      const previous = keep === 'restoreLinked' ? results.restorePage : results.restoreLinked;
      assert.equal(request.args.expectedRevision, previous.revision);
      assert.equal(request.args.baseVersion, previous.baseVersion);
    }
    if (request.args?.document?.title === 'Restored title' && !keep) {
      assert.equal(request.args.expectedRevision, results.restorePage.revision);
      assert.equal(request.args.baseVersion, results.restorePage.baseVersion);
      stale++;
    }
    if (keep) {
      const body = { result: results[keep] };
      state[keep] = pick ? pick(body, state) : body;
    }
  }
  assert.equal(stale, 1);
  assert.equal(reads, 3);
  assert.deepEqual(state.restoreUpdated, results.restoreUpdated);
});
