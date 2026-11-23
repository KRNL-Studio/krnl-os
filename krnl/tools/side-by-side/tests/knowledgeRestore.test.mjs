import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../knowledgeRestore.mjs';

test('restore fixture carries result IDs and revision guards through agent envelopes', () => {
  const state = {
    ws: 'workspace', restoreProject: 'project', restoreFolder: 'folder', restoreElsewhere: 'elsewhere',
    restoreKeyResult: { key: 'fixture-key', id: 'key-id' }, restoreViewKey: { key: 'viewer-key', id: 'viewer-id' },
    restoreForeignWorkspace: 'foreign-workspace', restoreForeignPage: 'foreign-page',
  };
  const results = {
    restoreParent: { documentId: 'parent', revision: 1, baseVersion: 2 },
    originPage: { documentId: 'origins', revision: 3, baseVersion: 4 },
    originLinked: { documentId: 'origins', revision: 5, baseVersion: 6 },
    restorePage: { documentId: 'page', revision: 3, baseVersion: 4 },
    restoreLinked: { documentId: 'page', revision: 5, baseVersion: 6 },
    restoreUpdated: { documentId: 'page', revision: 7, baseVersion: 8 },
  };
  const requests = [];
  for (const [kind, path, makeArgs, keep, pick] of steps) {
    if (kind !== 'agent') continue;
    // The runner serialises arguments and passes the HTTP body, { result }, to pick.
    const request = JSON.parse(JSON.stringify(makeArgs(state)));
    requests.push({ path, keep, request, linked: 'restoreLinked' in state });
    if (keep === 'restorePage') assert.equal(request.args.document.parentId, 'parent');
    if (keep === 'restoreLinked' || keep === 'restoreUpdated') {
      assert.equal(request.args.idMap.archivePage, 'page');
      const previous = keep === 'restoreLinked' ? results.restorePage : results.restoreLinked;
      assert.equal(request.args.expectedRevision, previous.revision);
      assert.equal(request.args.baseVersion, previous.baseVersion);
    }
    if (keep) {
      const body = { result: results[keep] };
      state[keep] = pick ? pick(body, state) : body;
    }
  }
  assert.deepEqual(requests.filter(({ path }) => path === 'agentApi:doc_read').map(({ request }) => request.args.id),
    ['origins', 'origins', 'page', 'page', 'page']);
  const originRestore = requests.find(({ keep }) => keep === 'originLinked').request.args;
  assert.deepEqual(originRestore.idMap, { archiveOrigins: 'origins', archiveParent: 'parent' });
  assert.equal(originRestore.expectedRevision, results.originPage.revision);
  assert.equal(originRestore.baseVersion, results.originPage.baseVersion);
  assert.match(originRestore.document.blocks[0].content[0].href, /^\/\/archive\.invalid\/api\/storage\//);
  // After the links, the first replacement still carries the page's original guards.
  const stale = requests.find(({ keep, request, linked }) => linked && !keep && request.agent === 'recovery@rog' && request.args.document?.title === 'Restored title' && request.args.folder === 'folder');
  assert.equal(stale.request.args.expectedRevision, results.restorePage.revision);
  assert.equal(stale.request.args.baseVersion, results.restorePage.baseVersion);
  // The hierarchy refusal maps the target's parent to the page that hangs beneath the target.
  const cycle = requests.find(({ request }) => request.args.document?._id === 'archiveParent' && request.args.phase === 'links');
  assert.deepEqual(cycle.request.args.idMap, { archiveParent: 'parent', archivePage: 'page' });
  const outside = requests.filter(({ request }) => request.args.folder === 'elsewhere');
  assert.deepEqual(outside.map(({ request }) => request.args.mode), ['update', 'copy']);
  assert.equal(outside[1].request.args.document.parentId, 'parent');
  const viewer = requests.filter(({ request }) => request.agent === 'viewer@rog');
  assert.ok(viewer.every(({ request }) => request.key === 'viewer-key'));
  assert.deepEqual(viewer.map(({ request }) => request.args.mode), ['copy', 'update']);
  // The view-only update names the restored page, so the target's own access is what refuses it.
  assert.deepEqual(viewer[1].request.args.idMap, { archivePage: 'page' });
  assert.equal(Object.keys(requests.find(({ request }) => request.args.idMap?.old0).request.args.idMap).length, 10_001);
  assert.deepEqual(state.restoreUpdated, results.restoreUpdated);
});
