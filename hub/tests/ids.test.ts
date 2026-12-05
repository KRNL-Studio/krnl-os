import { expect, test } from 'vitest';
import { looksLikeId, tableNumberOf } from '../src/lib/ids';
import { newId, tableNumberOf as serverTableNumberOf } from '../server/engine/ids';

// Ids made by today's backend (captured traffic in krnl/crates/krnl-api/tests/issues.rs).
const ISSUE = 'k1746zerxxp42ry0atypxk53j3nz99ms';
const PROJECT = 'kh71ghr15d8y1v8f626pp8hqsdzetr1b';
const MEMBER = 'k57eddnr09tpvfyds66h4qrb65xaqprx';
const ACTIVITY = 'jx738172aexafrksq07qpz8qe5vqymxw';

test('an issue id is read back to the issues table', () => {
  expect(tableNumberOf(ISSUE)).toBe(10008);
  expect(looksLikeId(ISSUE, 'issues')).toBe(true);
});

test('ids of other tables are not issue ids', () => {
  for (const id of [PROJECT, MEMBER, ACTIVITY]) {
    expect(tableNumberOf(id)).not.toBeNull();
    expect(looksLikeId(id, 'issues')).toBe(false);
  }
});

test('the page reads ids as the server reads them', () => {
  // Every table number up to the system tables, which take a third varint byte.
  for (const n of [1, 127, 128, 10008, 10271, 16383, 16384, 20002]) {
    for (let i = 0; i < 20; i++) {
      const id = newId(n);
      expect(tableNumberOf(id), id).toBe(serverTableNumberOf(id));
      expect(tableNumberOf(id.slice(0, -1)), id).toBe(serverTableNumberOf(id.slice(0, -1)));
    }
  }
});

test('a mistyped or cut-off link is not an id', () => {
  // The visual audit's broken link: 33 characters, which no table's id has.
  for (const id of [
    'k17000000000000000000000000000000',
    ISSUE.slice(0, 31),
    ISSUE.slice(0, -1),
    'LAU-2',
    '',
    'k1746zerxxp42ry0atypxk53j3nz99mi',
  ]) {
    expect(looksLikeId(id, 'issues'), id).toBe(false);
  }
  expect(looksLikeId(undefined, 'issues')).toBe(false);
});
