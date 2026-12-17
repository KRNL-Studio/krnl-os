/* The key column of an issue list (spec 7: key 56 mono 12 text-3). A project key is up to five letters and the number
   grows, so "ABCDE-1234" did not fit 56 px and its number, the part that tells issues apart, was cut. The column is as
   wide as the longest key in the list instead: measured in the key's own mono `ch`, so every character is one `ch`,
   never narrower than 56 px, and capped, so one stray key cannot take the title's room. IssueKey.tsx draws it. */

/** Keys longer than this are cut: five letters, a hyphen and a six digit number. */
export const KEY_CHARS_MAX = 12;

/** The lead column a key sits in. The key's own width sets it, the same in every row of the list. */
export const KEY_COLUMN = 'max-content';

/** How many characters the key column holds for these keys. */
export function keyChars(keys: Iterable<string>) {
  let n = 0;
  for (const k of keys) n = Math.max(n, k.length);
  return Math.min(n, KEY_CHARS_MAX);
}
