import assert from 'node:assert/strict';
import test from 'node:test';
import { answerOf, diff, missing, namer } from '../lib.mjs';
import importSteps from '../databaseImports.mjs';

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

test('import status endpoints compare progress while normalising their own clock readings', () => {
  for (const path of ['databaseImports:get', 'databaseImports:latest']) {
    const job = { status: 'done', startedAt: 1000, finishedAt: 2000, total: 2, added: 1, updated: 1 };
    const out = answer(job, path);
    assert.deepEqual(out.value, { ...job, startedAt: '<time>', finishedAt: '<time>' });
    assert.deepEqual(diff(out, answer({ ...job, startedAt: 3000, finishedAt: 4000 }, path)), []);
    for (const patch of [{ status: 'failed' }, { total: 3 }, { added: 2 }, { updated: 0 }]) {
      assert.notDeepEqual(out, answer({ ...job, ...patch }, path));
    }
  }
});

test('import clocks preserve missing, null, malformed and nested values', () => {
  for (const path of ['databaseImports:get', 'databaseImports:latest']) {
    const stamped = answer({ startedAt: 1000, finishedAt: 2000 }, path);
    assert.notDeepEqual(stamped, answer({ startedAt: 1000 }, path));
    assert.notDeepEqual(stamped, answer({ startedAt: 1000, finishedAt: null }, path));
    assert.equal(Object.hasOwn(answer({}, path).value, 'startedAt'), false);
    assert.equal(answer(null, path).value, null);
    assert.deepEqual(answer([{ startedAt: 1000 }], path).value, [{ startedAt: 1000 }]);
    for (const value of [null, '1000', true, [], {}, NaN, Infinity, -Infinity]) {
      assert.deepEqual(answer({ startedAt: value, finishedAt: value }, path).value, { startedAt: value, finishedAt: value });
    }
    assert.deepEqual(answer({ nested: { startedAt: 1000, finishedAt: 2000 } }, path).value,
      { nested: { startedAt: 1000, finishedAt: 2000 } });
  }
});

test('other endpoints, errors and arbitrary created cells keep literal clock-shaped values', () => {
  for (const [path, status] of [['databases:view', 'success'], ['databaseImports:get', 'error'], ['databaseImports:latest', 'error']]) {
    assert.notDeepEqual(answer({ startedAt: 1000, finishedAt: 2000 }, path, status),
      answer({ startedAt: 3000, finishedAt: 4000 }, path, status));
  }
  assert.notDeepEqual(answer({ rows: [{ values: { created: 1000 } }] }, 'databases:view'),
    answer({ rows: [{ values: { created: 2000 } }] }, 'databases:view'));
});

test('the import fixture names only its automatic creation-time cell for clock comparison', () => {
  const create = importSteps.find(([, path]) => path === 'databases:create');
  const properties = create[2]({}).properties;
  assert.deepEqual(properties.filter((p) => p.type === 'created_time'),
    [{ id: 'createdAt', name: 'Created', type: 'created_time' }]);
  assert.equal(importSteps.some(([, path, args]) => path === 'databaseImports:start'
    && args({}).columns.includes('createdAt')), true);
  const row = { values: { title: 'Imported', number: 7, createdAt: 1000 } };
  const out = answer({ rows: [row] }, 'databases:view');
  assert.deepEqual(out.value.rows[0].values, { title: 'Imported', number: 7, createdAt: '<time>' });
  assert.deepEqual(diff(out, answer({ rows: [{ values: { ...row.values, createdAt: 2000 } }] }, 'databases:view')), []);
  assert.notDeepEqual(out, answer({ rows: [{ values: { ...row.values, number: 8 } }] }, 'databases:view'));
});
