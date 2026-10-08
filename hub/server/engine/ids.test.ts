import { createHash } from 'node:crypto';
import { expect, test } from 'vitest';
import { newId, stableId, tableNumberOf } from './ids';

// Golden codec from the original implementation. Existing IDs and imported
// deterministic IDs must keep exactly the same bytes, including leading padding.
function originalId(table: number, seed: string) {
  const prefix = [];
  let remaining = table;
  while (remaining >= 128) {
    prefix.push((remaining & 127) | 128);
    remaining >>>= 7;
  }
  prefix.push(remaining);
  const body = [...prefix, ...createHash('sha256').update(seed).digest().subarray(0, 16)];
  let a = 0,
    b = 0;
  for (const byte of body) {
    a = (a + byte) % 255;
    b = (b + a) % 255;
  }
  const bytes = [...body, a, b];
  let number = 0n,
    out = '';
  for (const byte of bytes) number = (number << 8n) | BigInt(byte);
  for (let i = 0; i < Math.ceil((bytes.length * 8) / 5); i++) {
    out = '0123456789abcdefghjkmnpqrstvwxyz'[Number(number & 31n)] + out;
    number >>= 5n;
  }
  return out;
}
test('optimized IDs remain byte-for-byte compatible at every varint boundary, after cache eviction', () => {
  const tables = [0, 1, 127, 128, 10111, 16383, 16384, 2097151, 2097152];
  for (const table of tables)
    for (let i = 0; i < 20; i++) {
      const old = originalId(table, String(i));
      expect(stableId(table, String(i))).toBe(old);
      expect(tableNumberOf(old)).toBe(table);
      expect(tableNumberOf(newId(table))).toBe(table);
    }
  const first = stableId(10111, 'keep');
  for (let i = 0; i < 9000; i++) expect(tableNumberOf(stableId(10112, String(i)))).toBe(10112);
  expect(tableNumberOf(first)).toBe(10111);
  expect(tableNumberOf('invalid')).toBeNull();
  expect(tableNumberOf('Z'.repeat(32))).toBeNull();
});
