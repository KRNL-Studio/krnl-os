/** Importer-only metadata and SDK/engine controls. No registry handlers or services are loaded.
 * node krnl/tools/export/import-schema.mts --deps /path/to/hub/node_modules [--check]
 * Existing locked dependencies are read only; bundling/resolution stays in memory.
 * krnl-import's drift test hashes the files the snapshot is made from (`sources`) and fails when one changes;
 * Core CI runs on a change to each of their hub paths (.github/workflows/krnl-ci.yml).
 */
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { carriedType, omissions as fieldsLeftOut, schemaDigest } from './schema-digest.mts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const depArg = process.argv.indexOf('--deps');
const deps = await realpath(depArg < 0 ? path.join(root, 'hub/node_modules') : process.argv[depArg + 1]);
const require = createRequire(pathToFileURL(path.join(deps, '_import-schema.cjs')));
const { build } = require('esbuild');
const lock = JSON.parse(await readFile(path.join(root, 'hub/package-lock.json'), 'utf8'));
const packages = ['convex', '@convex-dev/prosemirror-sync', '@convex-dev/rate-limiter'];
const versions = {};
for (const name of packages) {
  const pkg = JSON.parse(await readFile(path.join(deps, name, 'package.json'), 'utf8'));
  assert.equal(pkg.version, lock.packages[`node_modules/${name}`].version, `${name} lock mismatch`);
  versions[name] = pkg.version;
}
const bundle = await build({
  stdin: { contents: `export { allTables } from './hub/server/engine/registry.ts';
    export { validate } from './hub/server/engine/validate.ts';
    export { stableId } from './hub/server/engine/ids.ts';
    export { convexToJson, jsonToConvex, v } from 'convex/values';`, resolveDir: root, loader: 'ts' },
  absWorkingDir: root, bundle: true, platform: 'node', format: 'esm', write: false, metafile: true,
  nodePaths: [deps], plugins: [{ name: 'read-locked-components', setup(b) {
    b.onResolve({ filter: /node_modules\// }, a => {
      const tail = a.path.split('node_modules/')[1];
      return { path: path.join(deps, tail) };
    });
  } }],
});
const { allTables, validate, stableId, convexToJson, jsonToConvex, v } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const registry = allTables().sort((a, b) => a.key.localeCompare(b.key, 'en'));
const numbers = Object.fromEntries(registry.map(t => [t.key, t.number]));
assert.equal(new Set(Object.values(numbers)).size, registry.length);
// Read only the literal export declarations, never import purge.ts (which loads handlers).
const purge = await readFile(path.join(root, 'hub/convex/lib/purge.ts'), 'utf8');
const omissions = {};
for (const entry of purge.matchAll(/^  (\w+): \{([\s\S]*?)(?=^  \w+: \{|^};)/gm)) {
  const rule = /export: (workspaceRows|sharedRows)\(([\s\S]*?)\)/.exec(entry[2]);
  if (rule) omissions[entry[1]] = [...rule[2].matchAll(/'([^']+)'/g)].map(m => m[1]);
}
assert.equal(Object.keys(omissions).length, 42);
omissions.users = Object.keys(registry.find(t => t.key === 'users').documentType.value)
  .filter(k => !['name', 'email', 'avatarUrl'].includes(k));
const selected = [...Object.keys(omissions), 'prosemirrorSync/snapshots', 'prosemirrorSync/deltas', '_storage', '_scheduled_functions'].sort();
function descriptor(d) {
  assert(d && typeof d === 'object');
  switch (d.type) {
    case 'object': for (const f of Object.values(d.value)) { assert.equal(typeof f.optional, 'boolean'); descriptor(f.fieldType); } break;
    case 'array': descriptor(d.value); break;
    case 'union': d.value.forEach(descriptor); break;
    case 'record': descriptor(d.keys); descriptor(d.values.fieldType); break;
    case 'id': assert(Object.keys(numbers).some(k => k === d.tableName || k.endsWith(`/${d.tableName}`))); break;
    case 'literal': assert(['string', 'number', 'boolean'].includes(typeof d.value)); break;
    case 'null': case 'number': case 'bigint': case 'boolean': case 'string': case 'bytes': case 'any': break;
    default: throw new Error(`Unsupported descriptor ${d.type}`);
  }
}
const tables = {};
for (const key of selected) {
  const t = registry.find(t => t.key === key);
  assert(t, key);
  if (t.documentType !== null) descriptor(t.documentType);
  else assert(['_storage', '_scheduled_functions'].includes(key));
  tables[key] = { number: t.number, documentType: t.documentType, omitted: omissions[key] ?? [] };
}
// What the snapshot is made from: the bundle's own files (below), the omissions read from purge.ts, the locked
// dependencies, and the exporter's people fields and digest, which the snapshot's digest must equal.
const inputs = new Set(['hub/convex/schema.ts', 'hub/shared/databases.ts', 'hub/shared/issueView.ts',
  'hub/server/engine/registry.ts', 'hub/server/engine/validate.ts', 'hub/server/engine/ids.ts',
  'hub/convex/lib/purge.ts', 'hub/package-lock.json', 'krnl/tools/export/export.mts',
  'krnl/tools/export/schema-digest.mts']);
for (const input of Object.keys(bundle.metafile.inputs)) {
  if (input === '<stdin>') continue;
  const absolute = await realpath(path.resolve(root, input));
  if (!absolute.startsWith(deps + path.sep)) inputs.add(path.relative(root, absolute));
}
const sources = {};
for (const p of [...inputs].sort()) sources[p] = createHash('sha256').update(await readFile(path.join(root, p))).digest('hex');
const dependencySources = {};
for (const p of ['convex/src/values/value.ts', 'convex/src/values/base64.ts',
  '@convex-dev/prosemirror-sync/dist/component/schema.js', '@convex-dev/rate-limiter/dist/component/schema.js']) {
  dependencySources[p] = createHash('sha256').update(await readFile(path.join(deps, p))).digest('hex');
}
// The export header's schemaDigest (export.mts SCHEMA_DIGEST): every table an export carries, which is every
// selected table but the scheduled jobs, which no export carries.
const carried = Object.entries(tables).filter(([key]) => key !== '_scheduled_functions');
const digestFor = (hosted: boolean) => schemaDigest(Object.fromEntries(carried.map(([key, t]) =>
  [key, carriedType(t.documentType, fieldsLeftOut(key, t.omitted, hosted))])), hosted);
const snapshot = { versions, sources, dependencySources, digest: digestFor(false), hostedDigest: digestFor(true), numbers, tables };
const cases = [];
function control(name, validator, encoded) {
  const d = validator.json;
  descriptor(d);
  let accepted = false, decoded = false, roundtrip = null;
  try {
    const value = jsonToConvex(encoded);
    decoded = true;
    roundtrip = convexToJson(value);
    try { validate(d, value, 'value'); accepted = true; } catch { /* engine refusal */ }
  } catch { /* SDK refusal */ }
  cases.push({ name, validator: d, encoded, decoded, accepted, roundtrip });
}
for (const [name, value] of [['negative-zero', -0], ['infinity', Infinity], ['negative-infinity', -Infinity], ['nan', NaN],
  ['int64-min', -(1n << 63n)], ['int64-max', (1n << 63n) - 1n], ['bytes', new Uint8Array([0, 255, 17]).buffer]]) {
  const encoded = convexToJson(value);
  control(name, typeof value === 'number' ? v.number() : typeof value === 'bigint' ? v.int64() : v.bytes(), encoded);
  control(`${name}-in-any`, v.any(), { nested: [encoded] });
  control(`${name}-is-not-object`, v.object({}), encoded);
}
for (const [name, encoded] of [['short-float', { $float: 'AA==' }], ['ordinary-float', { $float: 'AAAAAAAA8D8=' }],
  ['short-int', { $integer: '' }], ['bad-tag-type', { $bytes: 4 }], ['unknown-tag', { $no: '' }],
  ['two-tags', { $bytes: '', other: 0 }], ['unsupported-set', { $set: [] }], ['bad-length', { $bytes: 'A' }],
  ['url-safe', { $bytes: '__8=' }], ['sdk-nonalphabet', { $bytes: '!!!!' }], ['commit-ts', { $commitTs: null }],
  ['commit-ts-wrong', { $commitTs: 1 }], ['padding-start', { $bytes: '====' }],
  ['padding-extra', { $bytes: 'AA==junk' }], ['padding-odd', { $bytes: 'A===' }],
  ['nested-key-control', { nested: { ['bad\0key']: 1 } }], ['nested-key-unicode', { nested: { 'é': 1 } }], ['nested-malformed', { items: [{ $float: null }] }]]) control(name, v.any(), encoded);
for (const [name, val, encoded] of [
  ['nul-string', v.string(), 'a\0b'], ['required-any-null', v.object({ x: v.any() }), { x: null }],
  ['required-any-absent', v.object({ x: v.any() }), {}], ['optional-absent', v.object({ x: v.optional(v.string()) }), {}],
  ['optional-null', v.object({ x: v.optional(v.string()) }), { x: null }],
  ['nullable', v.union(v.null(), v.string()), null], ['closed', v.object({}), { x: 1 }],
  ['array-nested', v.array(v.object({ x: v.boolean() })), [{ x: 'no' }]],
  ['record', v.record(v.string(), v.number()), { x: 1 }], ['record-wrong', v.record(v.string(), v.number()), { x: 'no' }],
]) control(name, val, encoded);
for (const [name, number] of Object.entries(numbers)) {
  const id = stableId(number, 'import-schema-control');
  control(`id-${name}`, v.id(registry.find(t => t.key === name).name), id);
}
control('wrong-id-table', v.id('members'), stableId(numbers.users, 'import-schema-control'));
control('malformed-id', v.id('members'), 'not-an-id');
const controlsArg = process.argv.indexOf('--controls');
if (controlsArg >= 0) {
  const lines = JSON.parse(await readFile(process.argv[controlsArg + 1], 'utf8'));
  let checked = 0;
  for (const row of lines.filter(l => l.kind === 'row')) {
    const t = tables[row.table];
    assert(t, row.table);
    const projected = carriedType(t.documentType, t.omitted);
    if (projected === null) continue;
    validate(projected, jsonToConvex(row.doc), row.table);
    checked++;
  }
  console.log(`Verified ${checked} complete positive fixture rows with official SDK/engine validators`);
}
for (const [file, value] of [['row_schema.json', snapshot], ['row_schema_cases.json', cases]]) {
  const destination = path.join(root, 'krnl/crates/krnl-import/src', file);
  const rendered = JSON.stringify(value, null, 2) + '\n';
  if (process.argv.includes('--check')) assert.deepEqual(JSON.parse(await readFile(destination, 'utf8')), value, `${file} drift`);
  else await writeFile(destination, rendered);
}
console.log(`Verified ${selected.length} selected tables (${selected.length - 2} descriptors), ${registry.length} registry IDs, ${cases.length} SDK/engine controls; locked ${JSON.stringify(versions)}`);
