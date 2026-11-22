import assert from 'node:assert/strict';
import test from 'node:test';
import { answerOf, diff, missing, namer } from '../lib.mjs';

const database = missing(10110);
const otherDatabase = `${database.slice(0, -1)}${database.endsWith('0') ? '1' : '0'}`;
const row = missing(10111);
const otherRow = `${row.slice(0, -1)}${row.endsWith('0') ? '1' : '0'}`;
const cursor = (time, id = row, db = database) => JSON.stringify([db, time, id].map((v) => JSON.stringify(v)));
function answer(value, path = 'databases:convertProperty', status = 'success') {
  const name = namer();
  // These rows were already returned by rowsAdd. A different position must keep a different name.
  [database, otherDatabase, row, otherRow].forEach(name);
  return answerOf({ status, value }, name, path);
}

test('conversion cursors compare the database and row position while normalising their clock', () => {
  const a = answer({ cursor: cursor(1000.25), cleared: 0 });
  const b = answer({ cursor: cursor(2000.75), cleared: 0 });
  assert.deepEqual(diff(a, b), []);
  assert.deepEqual(JSON.parse(a.value.cursor).map((v) => JSON.parse(v)), ['<databases#1>', '<time>', '<databaseRows#1>']);
  assert.notDeepEqual(a, answer({ cursor: cursor(2000.75, otherRow), cleared: 0 }));
  assert.notDeepEqual(a, answer({ cursor: cursor(2000.75, row, otherDatabase), cleared: 0 }));
  assert.notDeepEqual(a, answer({ cursor: cursor(2000.75), cleared: 1 }));
});

test('finished, absent and malformed conversion cursors stay distinct', () => {
  assert.equal(answer({ cursor: null }).value.cursor, null);
  assert.equal(Object.hasOwn(answer({}).value, 'cursor'), false);
  assert.notDeepEqual(answer({ cursor: null }), answer({ cursor: cursor(1) }));
  for (const value of ['', '_end_cursor', 'broken', '[]', '["broken"]', cursor('1000'), cursor(null), cursor(Infinity), cursor(1, database), '["1","2","3","4"]']) {
    // Ordinary id naming still applies to strings, but no malformed clock becomes <time>.
    assert.equal(answer({ cursor: value }).value.cursor.includes('<time>'), false);
  }
});

test('only a successful convertProperty response normalises this cursor format', () => {
  for (const [path, status] of [['databases:undo', 'success'], ['databases:convertProperty', 'error']]) {
    assert.notDeepEqual(answer({ cursor: cursor(1000) }, path, status), answer({ cursor: cursor(2000) }, path, status));
  }
  assert.notDeepEqual(answer({ nested: { cursor: cursor(1000) } }), answer({ nested: { cursor: cursor(2000) } }));
});

test('the session list normalises only its own rows\' clock readings', () => {
  const row = { handle: 'cafe', cli: 'codex', cwd: 'fixture', startedAt: 1000, lastSeenAt: 2000 };
  const out = answer([row], 'liveSessions:mine');
  assert.deepEqual(out.value, [{ ...row, startedAt: '<time>', lastSeenAt: '<time>' }]);
  assert.deepEqual(diff(out, answer([{ ...row, startedAt: 3000, lastSeenAt: 4000 }], 'liveSessions:mine')), []);
  for (const patch of [{ handle: 'face' }, { cli: 'claude' }, { cwd: 'other' }, { lastSeenAt: null }]) {
    assert.notDeepEqual(out, answer([{ ...row, ...patch }], 'liveSessions:mine'));
  }
  assert.deepEqual(answer([{ nested: { startedAt: 1000 } }], 'liveSessions:mine').value, [{ nested: { startedAt: 1000 } }]);
  assert.notDeepEqual(answer([row], 'runs:list'), answer([{ ...row, lastSeenAt: 3000 }], 'runs:list'));
});

test('import status endpoints normalise only their own top-level clock readings', () => {
  for (const path of ['databaseImports:get', 'databaseImports:latest']) {
    const job = { status: 'done', startedAt: 1000, finishedAt: 2000, total: 2, added: 1, updated: 1 };
    const out = answer(job, path);
    assert.deepEqual(out.value, { ...job, startedAt: '<time>', finishedAt: '<time>' });
    assert.deepEqual(diff(out, answer({ ...job, startedAt: 3000, finishedAt: 4000 }, path)), []);
    for (const patch of [{ status: 'failed' }, { total: 3 }, { added: 2 }, { updated: 0 }, { finishedAt: null }]) {
      assert.notDeepEqual(out, answer({ ...job, ...patch }, path));
    }
    assert.deepEqual(answer({ nested: { startedAt: 1000 } }, path).value, { nested: { startedAt: 1000 } });
    assert.notDeepEqual(answer({ startedAt: 1000 }, path, 'error'), answer({ startedAt: 2000 }, path, 'error'));
  }
  assert.notDeepEqual(answer({ startedAt: 1000 }, 'databases:view'), answer({ startedAt: 2000 }, 'databases:view'));
});

test('the live feed normalises only each item’s ISO clock and retains order and preview text', () => {
  const path = 'agentLive:feed';
  const at = '2026-11-21T12:00:00.001Z';
  const later = '2026-11-21T12:00:00.002Z';
  const first = { id: 'first', at, text: at };
  const second = { id: 'second', at: later, text: 'Second message' };
  const feed = (items, endpoint = path, status = 'success') => answer(items, endpoint, status);
  const out = feed([first, second]);
  assert.deepEqual(out.value, [{ ...first, at: '<time>' }, { ...second, at: '<time>' }]);
  assert.deepEqual(diff(out, feed([{ ...first, at: later }, second])), []);
  for (const item of [
    { id: 'first', text: at },
    { ...first, at: null },
    { ...first, at: 1000 },
    { ...first, at: 'broken' },
    { ...first, at: '<time>' },
    { ...first, at: '2026-02-30T12:00:00.001Z' },
    { ...first, text: later },
    { ...first, id: 'other' },
  ]) {
    assert.notDeepEqual(out, feed([item, second]));
  }
  assert.notDeepEqual(feed([{ at: 1000 }]), feed([{ at: 2000 }]));
  assert.notDeepEqual(feed([{ at: '<time>' }]), feed([{ at: '<time><time>' }]));
  assert.notDeepEqual(out, feed([second, first]));
  assert.equal(feed([{ nested: { at } }]).value[0].nested.at, at);
  assert.equal(feed([first], 'agentLive:sessionPush').value[0].at, at);
  assert.equal(feed([first], path, 'error').value[0].at, at);
});

test('the runs list normalises only finite order and end clocks directly under run', () => {
  const path = 'runs:list';
  const first = { run: { _id: 'first', order: 1000, endedAt: 2000, releasedAt: 3000, heartbeatAt: 4000 }, order: 1 };
  const second = { run: { _id: 'second', order: 1001 } };
  const list = (rows, endpoint = path, status = 'success') => answer(rows, endpoint, status);
  const out = list([first, second]);
  assert.deepEqual(out.value, [
    { ...first, run: { ...first.run, order: '<time>', endedAt: '<time>' } },
    { run: { _id: 'second', order: '<time>' } },
  ]);
  assert.deepEqual(diff(out, list([{ ...first, run: { ...first.run, order: 5000, endedAt: 6000 } }, second])), []);
  for (const fields of [{ order: '1000' }, { order: '<time>' }, { endedAt: null }, { order: Infinity }, { endedAt: NaN }, { releasedAt: 5000 }, { heartbeatAt: 5000 }, { _id: 'other' }]) {
    assert.notDeepEqual(out, list([{ ...first, run: { ...first.run, ...fields } }, second]));
  }
  assert.notDeepEqual(out, list([{ ...first, order: 2 }, second]));
  assert.deepEqual(list([{ run: { order: { at: 1000 } } }]).value[0].run.order, { at: 1000 });
  assert.notDeepEqual(out, list([second, first]));
  assert.notDeepEqual(out, list([first, { run: { ...second.run, endedAt: 2001 } }]));
  assert.equal(list([{ run: { nested: { order: 1000, endedAt: 2000 } } }]).value[0].run.nested.order, 1000);
  assert.equal(list([first], 'runs:other').value[0].run.order, 1000);
  assert.equal(list([first], path, 'error').value[0].run.endedAt, 2000);
});
