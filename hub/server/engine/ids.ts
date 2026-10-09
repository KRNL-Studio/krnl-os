// Document IDs in Convex's own format, so every ID that existed before the move
// to Postgres still works, and a new one is indistinguishable from an old one.
//
// An ID is 20 bytes written in base32 (32 characters): the table's number as a
// varint, 16 random bytes, and a 2-byte footer. The table can be read back from
// the ID alone, which is what `ctx.db.normalizeId` and `ctx.db.get(id)` rely on.
import { createHash, randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const LOOKUP = new Map([...ALPHABET].map((c, i) => [c, i]));

function varint(n: number): number[] {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}

function toBase32(bytes: Uint8Array): string {
  let buffer = 0;
  let bits = Math.ceil((bytes.length * 8) / 5) * 5 - bytes.length * 8;
  let out = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  return out;
}

// Bulk history repeats the same workspace, database, row and actor IDs. Decoding
// is pure; a bounded cache keeps those checks cheap without retaining documents.
const numbers = new Map<string, number>();

/** The table number an ID was made for, or null if it is not an ID. */
export function tableNumberOf(id: string): number | null {
  if (typeof id !== 'string' || id.length < 31 || id.length > 37) return null;
  const cached = numbers.get(id);
  if (cached !== undefined) return cached;
  const byteLen = Math.floor((id.length * 5) / 8);
  const bytes: number[] = [];
  let buffer = 0;
  let bits = -(id.length * 5 - byteLen * 8);
  for (const c of id) {
    const digit = LOOKUP.get(c);
    if (digit === undefined) return null;
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
      buffer &= (1 << bits) - 1;
    }
  }
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 5 && i < bytes.length; i++) {
    value |= (bytes[i] & 0x7f) << shift;
    if (!(bytes[i] & 0x80)) {
      if (byteLen - (i + 1) !== 18) return null;
      if (numbers.size >= 8192) numbers.clear();
      numbers.set(id, value);
      return value;
    }
    shift += 7;
  }
  return null;
}

export function newId(tableNumber: number): string {
  const body = [...varint(tableNumber), ...randomBytes(16)];
  // Convex checks a footer; nothing here does, but keep the length and shape.
  let a = 0;
  let b = 0;
  for (const x of body) {
    a = (a + x) % 255;
    b = (b + a) % 255;
  }
  return toBase32(Uint8Array.from([...body, a, b]));
}

/** The same ID every time for the same seed (re-running an import must not duplicate). */
export function stableId(tableNumber: number, seed: string): string {
  const body = [...varint(tableNumber), ...createHash('sha256').update(seed).digest().subarray(0, 16)];
  let a = 0;
  let b = 0;
  for (const x of body) {
    a = (a + x) % 255;
    b = (b + a) % 255;
  }
  return toBase32(Uint8Array.from([...body, a, b]));
}
