// A project's key names its issues (KS-12), so no two projects in a workspace may share one. Every
// project is made by `insertProject` (convex/lib/projectKeys.ts), which looks at the others first,
// and the key is changed only by `projects.update`, which refuses a taken key (KOB-54: the importer
// inserted projects itself, and production now has two keyed KS). This keeps a new file from
// opening another way in: whoever needs one reads the comment on `insertProject` and uses it.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const ROOT = path.join(__dirname, '..');
const sources = ['convex', 'convex/lib', 'server']
  .flatMap((dir) =>
    fs
      .readdirSync(path.join(ROOT, dir))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
      .map((f) => `${dir}/${f}`),
  )
  .filter((file) => !file.startsWith('convex/_generated'));
const filesMatching = (pattern: RegExp) =>
  sources.filter((file) => pattern.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));

test('only insertProject inserts a project', () => {
  expect(
    filesMatching(/\.insert\(\s*['"]projects['"]/),
    'A project is made by insertProject() in convex/lib/projectKeys.ts, which gives it a key no other project in the workspace has.',
  ).toEqual(['convex/lib/projectKeys.ts']);
});

test('only projects.update changes a project key, and it refuses a taken one', () => {
  expect(
    filesMatching(/\.(patch|replace)\(\s*['"]projects['"][^)]*\bkey\b/s),
    'A key is changed in convex/projects.ts, after assertKeyFree().',
  ).toEqual([]);
  const update = fs.readFileSync(path.join(ROOT, 'convex/projects.ts'), 'utf8');
  expect(update).toMatch(/assertKeyFree\(/);
});
