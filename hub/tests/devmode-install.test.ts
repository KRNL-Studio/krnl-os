// What the Dev mode page tells an app to add: the loader both ways, and the policy dev mode needs while it is open.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { bundlerSnippet, COPY_LOADER, INSTALL, policy, policyText, scriptSnippet } from '../src/devmode/install';

const SITE = 'k1234567890abcdefghjkmnpqr';
const pkg = path.resolve(import.meta.dirname, '../../packages/devmode');
const manifest = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')) as {
  name: string;
  exports: Record<string, unknown>;
};

test('the bundler snippet imports what the package exports, and starts with the site', () => {
  expect(INSTALL).toBe(`npm install ${manifest.name}`);
  expect(bundlerSnippet(SITE)).toBe(
    `import { startDevmode } from '@krnl/devmode/loader';\n\nstartDevmode({ site: '${SITE}' });`,
  );
  expect(Object.keys(manifest.exports)).toContain('./loader');
  expect(fs.readFileSync(path.join(pkg, 'src/loader.ts'), 'utf8')).toMatch(/export function startDevmode/);
});

test('the script snippet and the copy step name the file the package builds', () => {
  expect(Object.keys(manifest.exports)).toContain('./dist/devmode-loader.js');
  expect(COPY_LOADER).toContain('@krnl/devmode/dist/devmode-loader.js');
  expect(scriptSnippet(SITE)).toBe(`<script src="/devmode-loader.js" data-site="${SITE}"></script>`);
  // The script reads the same data attributes the build's entry reads.
  expect(fs.readFileSync(path.join(pkg, 'src/script.ts'), 'utf8')).toMatch(/dataset/);
});

test('neither way loads anything from KRNL OS until dev mode is opened', () => {
  // The loader is the app's own file, so no snippet points at KRNL OS.
  for (const text of [bundlerSnippet(SITE), scriptSnippet(SITE)]) expect(text).not.toMatch(/krnl\.studio|https?:/);
});

test('the policy is the three things dev mode loads, and what its own page needs', () => {
  const os = 'https://os.krnl.studio';
  expect(policyText(os).split('\n')).toEqual([
    'script-src https://os.krnl.studio',
    'frame-src https://os.krnl.studio',
    "connect-src 'self'",
    "style-src 'unsafe-inline'",
    'img-src data:',
  ]);
  for (const p of policy(os)) expect(p.why).not.toBe('');
});
