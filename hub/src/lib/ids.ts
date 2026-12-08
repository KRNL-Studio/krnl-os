/**
 * The shape of a record id, checked before a call (docs/design/kernel-ui-spec.md 3.18). Convex ids, and the ids
 * krnl's `new_id` makes, are 32 characters of Convex's base32 (digits and lower-case letters without i, l, o and
 * u). A link with any other shape is Not found at once, with no call to either backend.
 */
const ID = /^[0-9a-hjkmnp-tv-z]{32}$/;

export function looksLikeId(value: string | null | undefined): value is string {
  return typeof value === 'string' && ID.test(value);
}
