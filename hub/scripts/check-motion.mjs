import { readdirSync, readFileSync } from 'node:fs';
import { audit, ratchet } from './design-system.mjs';
import { hints, scan } from './motion.mjs';
import { previousBaseline } from './previous-baseline.mjs';

const path = 'scripts/motion-baseline.json';
const files = ['src', 'public/canvas'].flatMap((dir) =>
  readdirSync(dir, { recursive: true })
    .filter((file) => /\.(?:[jt]sx?|css)$/.test(file))
    .map((file) => dir + '/' + file.replaceAll('\\', '/')),
);
const result = audit(
  files.sort().flatMap((file) => scan(file, readFileSync(file, 'utf8'))),
  [],
);
const options = { name: 'motion', prefix: '', hints };
const problems = ratchet(result, JSON.parse(readFileSync(path, 'utf8')), previousBaseline(path), options);
if (process.argv.includes('--list')) {
  for (const f of result.remaining) console.log(`${f.file}:${f.line} [${f.rule}] ${f.value}`);
}
console.log(`Motion: ${result.remaining.length} findings.`);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}
