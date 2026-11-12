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
