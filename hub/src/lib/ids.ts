/**
 * The shape of a record id, checked before a call (docs/design/kernel-ui-spec.md 3.18). Convex ids, and the ids
 * krnl's `new_id` makes, are 32 characters of Convex's base32 (digits and lower-case letters without i, l, o and
 * u). A link with any other shape is Not found at once, with no call to the core.
 */
const ID = /^[0-9a-hjkmnp-tv-z]{32}$/;

export function looksLikeId(value: string | null | undefined): value is string {
  return typeof value === 'string' && ID.test(value);
}

// Document ids are 20 bytes in base32: the table's number as a varint, 16 bytes and a 2-byte footer.
// The core reads the table back from the id alone and refuses a call whose id is of another table,
// or is not an id at all, with a plain "Server Error". A page that takes an id from its address checks
// it here first, so a mistyped or cut-off link shows "not found" instead of a failed page.

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

/** The numbers the core gives the tables a page reads by an id from its address. Never renumber one. */
const TABLES = { issues: 10008, workspaces: 10017, databases: 10110, databaseRows: 10111, uiPages: 40010 } as const;

/** The table number an id was made for, or null if it is not an id. */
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

/** Whether `id` is an id of `table`, as the backends' argument check decides it. */
export function isIdOf(id: string | undefined, table: keyof typeof TABLES): boolean {
  return id !== undefined && tableNumberOf(id) === TABLES[table];
}
