import assert from 'node:assert/strict';
import test from 'node:test';
import steps from '../filesAccess.mjs';

const KEPT = { fws: 'files-ws', papers: 'papers-project', ann: 'ann-member', shut: 'shut-folder', open: 'open-doc', closed: 'closed-doc', old: 'old-doc', code: 'ABCD-EFGH' };

function defined(value) {
  assert.notEqual(value, undefined, 'a call must not send a lost value');
  if (value && typeof value === 'object') for (const child of Object.values(value)) defined(child);
}

/** The attachment requests the script sends, by whom, with each kept value answered from `kept`. */
function uploads(kept = KEPT) {
  const state = { caller: { name: 'Ann', email: 'ann@atlas.test' } };
  const sent = [];
  for (const [kind, path, makeArgs, keep, pick, who] of steps) {
    if (kind === 'jobs') continue;
    const args = makeArgs(state);
    // A request's own fields may be left out (`method`, `headers`); what it names may not.
    defined(kind === 'http' && typeof args === 'object' ? { body: args.body ?? '', headers: args.headers ?? {} } : args);
    if (kind === 'http' && path.startsWith('attachments:')) sent.push({ who, ...args });
    if (keep) state[keep] = pick ? pick({ _id: kept[keep], me: { _id: kept[keep] }, display: kept[keep] }, state) : kept[keep];
  }
  return sent;
}

test('the attachment requests name the kept pages and are signed in as their people, but the first', () => {
  const sent = uploads();
  assert.equal(sent[0].signIn, false);
  assert.equal(sent[0].who, undefined);
  assert.ok(sent.slice(1).every((r) => r.signIn === true && ['ann', 'fay', 'gus'].includes(r.who)));
  const docs = sent.filter((r) => r.url === '/api/attachments/start' && r.body?.startsWith('{"')).map((r) => [r.who, JSON.parse(r.body).docId]);
  assert.deepEqual(docs.filter(([, d]) => d === 'open-doc').map(([w]) => w), ['ann', 'ann', 'ann', 'ann', 'gus']);
  assert.ok(docs.some(([w, d]) => w === 'fay' && d === 'closed-doc'));
  assert.ok(docs.some(([w, d]) => w === 'ann' && d === 'old-doc'));
  assert.ok(docs.some(([w, d]) => w === 'ann' && d === 'papers-project'));
  assert.ok(docs.every(([, d]) => typeof d === 'string'));
  assert.equal(sent.filter((r) => r.headers?.['x-atlas-upload-key']).length, 4);
});

test('a lost page is caught before it is sent', () => {
  assert.throws(() => uploads({ ...KEPT, closed: undefined }), /lost value/);
});
