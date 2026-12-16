/* Stand-in for src/lib/ids.ts in the design preview. A real record id is 32 characters of Convex's base32, and
   the app shows Not found for any other shape (kernel-ui-spec 3.18). The sample data keeps short readable ids
   (ws1, p_vale, i30, c_general) because the e2e, axe and verify scripts open those URLs by hand, so here an id
   may also have the sample data's shape. The real check is unchanged and still decides for real ids. */
import { isIdOf as realIsIdOf, looksLikeId as realShape } from '../src/lib/ids';

// Every other export is the real one, so a page that imports a new helper from @/lib/ids still builds here.
export * from '../src/lib/ids';

/** The sample data's ids: a lower-case letter, then lower-case letters, digits and underscores. */
export const SAMPLE_ID = /^[a-z][a-z0-9_]{0,39}$/;

export function looksLikeId(value: string | null | undefined): value is string {
  return realShape(value) || (typeof value === 'string' && SAMPLE_ID.test(value));
}

/** Whether `id` is an id of `table`. A sample id has no table inside it, so any sample id passes; an id with the
    real shape still goes by the real check. */
export function isIdOf(id: string | undefined, table: Parameters<typeof realIsIdOf>[1]): boolean {
  if (id === undefined) return false;
  return realShape(id) ? realIsIdOf(id, table) : SAMPLE_ID.test(id);
}
