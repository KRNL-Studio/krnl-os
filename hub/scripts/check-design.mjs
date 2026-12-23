import { previousBaseline } from './previous-baseline.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { audit, ratchet, scan } from './design-system.mjs';

const read = (path) => readFileSync(path, 'utf8');
const path = 'scripts/design-baseline.json';

const findings = readdirSync('src', { recursive: true })
  .filter((file) => /\.(tsx?|css)$/.test(file))
  .sort()
  .flatMap((file) => scan(file.replaceAll('\\', '/'), read('src/' + file)));
const result = audit(findings, JSON.parse(read('scripts/design-data.json')));
const problems = ratchet(result, JSON.parse(read(path)), previousBaseline(path));
if (process.argv.includes('--list')) {
  for (const f of result.remaining) console.log(`src/${f.file}:${f.line} [${f.rule}] ${f.value}`);
}
console.log(`Design system: ${result.remaining.length} findings, ${result.escaped} declared data values.`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}
