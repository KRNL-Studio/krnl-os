// Keep the generated module lists in step with convex/*.ts, now that `npx convex dev`
// no longer runs (Atlas's functions run on server/engine, not Convex):
//   - convex/_generated/api.d.ts: the typed `api.x.y` references
//   - server/modules.ts: the modules the engine can load
// Run after adding, renaming or removing a file in convex/:  npm run codegen
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const convexDir = join(root, 'convex');
const SKIP = new Set(['schema', 'auth.config', 'convex.config']);

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return f === '_generated' ? [] : walk(p);
    return f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts') ? [relative(convexDir, p).replace(/\.ts$/, '')] : [];
  });
}
const all = walk(convexDir).filter((m) => !SKIP.has(m)).sort();
const ident = (m) => m.replace(/\//g, '_').replace(/[^A-Za-z0-9_]/g, '_');
const key = (m) => (/^[A-Za-z_$][\w$]*$/.test(m) ? m : JSON.stringify(m));

// api.d.ts: replace the imports and the ApiFromModules list; keep everything else.
const apiPath = join(convexDir, '_generated', 'api.d.ts');
let api = readFileSync(apiPath, 'utf8');
api = api.replace(' * To regenerate, run `npx convex dev`.', ' * To regenerate, run `npm run codegen`.');
const firstImport = api.indexOf('import type * as ');
const afterImports = api.indexOf('import type {', firstImport);
api = api.slice(0, firstImport) + all.map((m) => `import type * as ${ident(m)} from "../${m}.js";\n`).join('') + '\n' + api.slice(afterImports);
api = api.replace(/declare const fullApi: ApiFromModules<\{[\s\S]*?\n\}>;/, `declare const fullApi: ApiFromModules<{\n${all.map((m) => `  ${key(m)}: typeof ${ident(m)};`).join('\n')}\n}>;`);
writeFileSync(apiPath, api);

// server/modules.ts: function modules only (top level; lib/ holds helpers).
const top = all.filter((m) => !m.includes('/'));
const modulesPath = join(root, 'server', 'modules.ts');
const old = readFileSync(modulesPath, 'utf8');
const start = old.indexOf('export const appModules');
const end = old.indexOf('};', start) + 2;
writeFileSync(modulesPath, old.slice(0, start) + `export const appModules: Record<string, Loader> = {\n${top.map((m) => `  ${key(m)}: () => import('../convex/${m}'),`).join('\n')}\n};` + old.slice(end));
console.log(`codegen: ${all.length} modules in api.d.ts, ${top.length} in server/modules.ts`);
