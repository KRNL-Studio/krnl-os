import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Vitest starts a new process for each test file, and loading the app again in each one is most of the
// processor time a file with plain checks takes. A plain file can share its process with others: it has no
// page, no mocks or fake timers, starts no process or server, and changes nothing that belongs to the whole
// process. The rule reads the file's own text and errs towards a process of its own, so a new test needs no
// setting. A word in a comment counts too.
const NEEDS_ITS_OWN = [
  /@vitest-environment|jsdom|happy-dom/,
  /\bvi\b/,
  /\bprocess\.(?!cwd\(|execPath\b|platform\b|version)/,
  /child_process|worker_threads|node:(?:cluster|http|https|net|vm)\b/,
  /\bglobal(?:This)?\b|defineProperty|\b(?:window|document|navigator|localStorage|sessionStorage)\b/,
  /\bset(?:Timeout|Interval)\b|\bDate\.now\b/,
  // Another file in the tests folder may do any of these. Its data files cannot.
  /from '\.\/(?!.*\.json')/,
];

export const isPlain = (file: string, text: string) =>
  file.endsWith('.ts') && !NEEDS_ITS_OWN.some((sign) => sign.test(text));

// These start the built test core, or ask it something (tests/setup.ts, tests/core.ts). CI runs them in a job
// that builds it and every other file in one that does not, where a file this misses fails for want of a core.
const NEEDS_CORE = /'\.\/(?:core|setup)'|\bstartCore\b/;

export const needsCore = (text: string) => NEEDS_CORE.test(text);

/** Each test file under `hub`, sorted into the plain ones, those that need the core and the rest, as paths from `hub`. */
export function sortTests(hub: string) {
  const files = ['src', 'tests'].flatMap((dir) =>
    readdirSync(join(hub, dir), { recursive: true, encoding: 'utf8' })
      .filter((name) => /\.test\.tsx?$/.test(name))
      .map((name) => `${dir}/${name.replaceAll('\\', '/')}`),
  );
  const sorted = { plain: [] as string[], core: [] as string[], own: [] as string[] };
  for (const file of files.sort()) {
    const text = readFileSync(join(hub, file), 'utf8');
    sorted[needsCore(text) ? 'core' : isPlain(file, text) ? 'plain' : 'own'].push(file);
  }
  return sorted;
}
