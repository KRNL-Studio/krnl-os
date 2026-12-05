/**
 * The shape of a record id, checked before a call (docs/design/kernel-ui-spec.md 3.18). Convex ids, and the ids
 * krnl's `new_id` makes, are 32 characters of Convex's base32 (digits and lower-case letters without i, l, o and
 * u). A link with any other shape is Not found at once, with no call to either backend.
 *
 * An id is 20 bytes in base32: the table's number as a varint, 16 bytes and a 2-byte footer. Both backends read
 * the table back from the id alone and refuse a call whose id is of another table with a plain "Server Error". So
 * a page that knows which table its id names passes it, and an id of another table is Not found too.
 */
const ID = /^[0-9a-hjkmnp-tv-z]{32}$/;

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** The numbers both backends give the tables a page reads by an id from its address. Never renumber one. */
const TABLES = { issues: 10008 } as const;

export type IdTable = keyof typeof TABLES;

export function looksLikeId(value: string | null | undefined, table?: IdTable): value is string {
  if (typeof value !== 'string' || !ID.test(value)) return false;
  return table === undefined || tableNumberOf(value) === TABLES[table];
}

/** The table number an id was made for, or null if it is not an id. Decodes as `hub/server/engine/ids.ts` does. */
export function tableNumberOf(id: string): number | null {
  if (id.length < 31 || id.length > 37) return null;
  const byteLen = Math.floor((id.length * 5) / 8);
  const bytes: number[] = [];
  let buffer = 0;
  let bits = -(id.length * 5 - byteLen * 8);
  for (const c of id) {
    const digit = ALPHABET.indexOf(c);
    if (digit < 0) return null;
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
      buffer &= (1 << bits) - 1;
    }
  }
  let value = 0;
  for (let i = 0; i < 5 && i < bytes.length; i++) {
    value |= (bytes[i] & 0x7f) << (7 * i);
    if (!(bytes[i] & 0x80)) return byteLen - (i + 1) === 18 ? value : null;
  }
  return null;
}
