// The signed kit manifest (public/agent/kit.json) is made at deploy and not committed, so a copy left
// behind goes stale as soon as a kit file changes. A stale one once sat in public/agent with three files
// (atlas-mcp.mjs, atlas-tools.mjs, atlas-knowledge.mjs) off, and every build copied it. These fail when a
// build would ship a manifest that no longer matches its kit, and when the kit's one file list drifts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { staleKitManifest } from '../scripts/kit-build';
// @ts-expect-error plain JS script
import { KIT_FILES, manifestFor } from '../scripts/kit-sign.mjs';

const AGENT = path.resolve(import.meta.dirname, '../public/agent');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A built agent folder: the real kit, with a kit.json made for it. */
function built() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-manifest-'));
  dirs.push(dir);
  for (const f of [...(KIT_FILES as string[]), 'kit-files.json']) fs.copyFileSync(path.join(AGENT, f), path.join(dir, f));
  fs.writeFileSync(path.join(dir, 'kit.json'), JSON.stringify(manifestFor(dir), null, 2));
  return dir;
}

test('a manifest that matches its kit is kept; none at all is fine', () => {
  const dir = built();
  expect(staleKitManifest(dir)).toBeNull();
  fs.rmSync(path.join(dir, 'kit.json'));
  expect(staleKitManifest(dir)).toBeNull();
});

test('a manifest is stale once any kit file changes, or the kit gains a file it does not cover', () => {
  const dir = built();
  for (const f of ['atlas-mcp.mjs', 'atlas-tools.mjs', 'atlas-knowledge.mjs']) fs.appendFileSync(path.join(dir, f), '\n// changed\n');
  expect(staleKitManifest(dir)).toBe('kit.json no longer matches atlas-knowledge.mjs, atlas-mcp.mjs, atlas-tools.mjs');
  const fresh = built();
  const m = JSON.parse(fs.readFileSync(path.join(fresh, 'kit.json'), 'utf8'));
  delete m.files['atlas-kit.mjs'];
  fs.writeFileSync(path.join(fresh, 'kit.json'), JSON.stringify(m));
  expect(staleKitManifest(fresh)).toBe('kit.json does not cover atlas-kit.mjs');
});

test('the kit has one file list, every file in it exists, and it is only scripts a device runs', () => {
  const listed = JSON.parse(fs.readFileSync(path.join(AGENT, 'kit-files.json'), 'utf8')) as string[];
  expect(KIT_FILES).toEqual(listed);
  expect(new Set(listed).size).toBe(listed.length);
  for (const f of listed) {
    expect(f, f).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:mjs|sh|ps1)$/);
    expect(fs.existsSync(path.join(AGENT, f)), f).toBe(true);
  }
  // The scripts a person runs by hand to connect are not part of what a device updates itself to.
  expect(listed).not.toContain('setup.sh');
  expect(listed).not.toContain('setup.ps1');
});
