// What a signed-in browser downloads before the first page is usable, gzipped.
// npx vite build --manifest, then: node scripts/first-load.mjs [dist] [first page's source file]
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const dist = process.argv[2] ?? 'dist';
const page = process.argv[3] ?? 'src/today/Today.tsx';
const manifest = JSON.parse(fs.readFileSync(path.join(dist, '.vite/manifest.json'), 'utf8'));
const files = new Map([['index.html', 'page'], ['theme-init.js', 'script']]);
const seen = new Set();
const known = (name) => Object.keys(manifest).find((key) => key === name || manifest[key].src === name);

/** A chunk, everything it imports and its stylesheets. Lazy imports are left out. */
function take(name) {
  const key = known(name);
  if (!key) throw new Error(`Not in the build: ${name}`);
  if (seen.has(key)) return;
  seen.add(key);
  const chunk = manifest[key];
  files.set(chunk.file, 'script');
  for (const file of chunk.css ?? []) files.set(file, 'style');
  for (const next of chunk.imports ?? []) take(next);
}
for (const entry of ['index.html', 'src/boot.tsx', 'src/shell/Shell.tsx', page, ...process.argv.slice(4)]) take(entry);

const totals = {};
for (const [file, kind] of files) {
  const size = gzipSync(fs.readFileSync(path.join(dist, file)), { level: 9 }).length;
  totals[kind] = (totals[kind] ?? 0) + size;
}
const total = Object.values(totals).reduce((sum, size) => sum + size, 0);
const kb = (size) => (size / 1024).toFixed(1).padStart(7) + ' KB';
for (const [kind, size] of Object.entries(totals)) console.log(kind.padEnd(8), kb(size));
console.log('total   ', kb(total));
