// What counts as a secret in the schema, for the tests that keep secrets out of an export: the map test
// (purge-map.test.ts) checks that every such field is removed, and convex/exports.test.ts that none gets out.
export type Validator = { type: string; tableName?: string; value?: unknown };

/** Fields whose name says a secret, a code or a way to sign in. Matched at any depth. */
export const SECRET_NAME =
  /hash|token|secret|credential|seal|nonce|challenge|password|signature|cookie|salt|cipher|^code$|^sid$|^sub$/i;
/** Names that look like secrets and are not, each with why. Anything else that matches must be in `never`. */
export const NOT_A_SECRET: Record<string, string> = {
  'docs.sourceHash': 'a digest of imported text, kept to spot a repeat import',
  'docs.restoreProvenance.sourceHash': 'the same digest, on a restored revision',
};
/** Every field path in a validator, with the top-level field it sits in. */
export function pathsIn(v: Validator, prefix = '', top = '', out: { path: string; top: string }[] = []) {
  if (v.type === 'object') {
    for (const [name, f] of Object.entries(v.value as Record<string, { fieldType: Validator }>)) {
      out.push({ path: `${prefix}${name}`, top: top || name });
      pathsIn(f.fieldType, `${prefix}${name}.`, top || name, out);
    }
  } else if (v.type === 'array') pathsIn(v.value as Validator, prefix, top, out);
  else if (v.type === 'union') for (const x of v.value as Validator[]) pathsIn(x, prefix, top, out);
  else if (v.type === 'record') pathsIn((v.value as { fieldType: Validator }).fieldType, `${prefix}*.`, top, out);
  return out;
}
