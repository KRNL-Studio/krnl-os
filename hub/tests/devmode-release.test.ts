// Released dev mode overlays never change (docs/devmode.md, "The overlay is pinned"): each version is a file in
// the repository, listed with its hash, and the release script cannot touch one that exists.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { OVERLAY_INTEGRITY, OVERLAY_ORIGIN, OVERLAY_PATH, OVERLAY_VERSION } from '../../packages/devmode/src/pinned';
import { VERSION, layout } from '../scripts/devmodeBundle';
import { forbiddenInBundle } from '../scripts/devmodeCheck';
import { compareVersions, integrityOf, latestVersion, readManifest, releaseOverlay } from '../scripts/devmodeRelease';

const hub = path.join(__dirname, '..');
const where = layout(hub);
const manifest = readManifest(hub);
const versions = Object.keys(manifest.versions);
const COMMIT = 'a'.repeat(40);
// Versions the script has not released yet, whatever has been released by the time this runs.
const [major, minor, patch] = latestVersion(manifest)!.split('.').map(Number);
const NEXT = `${major}.${minor}.${patch + 1}`;
const LATER = `${major}.${minor}.${patch + 2}`;

describe('the released overlays in the repository', () => {
  test('there is a release, and it is the first: 0.2.0', () => {
    expect(versions[0]).toBe('0.2.0');
  });

  test('every listed version has its file, and the file is the one that was hashed', () => {
    for (const version of versions) {
      expect(version, 'a plain x.y.z').toMatch(VERSION);
      expect(fs.existsSync(where.file(version)), `${version} is listed but its file is missing`).toBe(true);
      expect(integrityOf(fs.readFileSync(where.file(version))), `${version} has changed since it was released`).toBe(manifest.versions[version].integrity);
      expect(manifest.versions[version].integrity).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/);
      expect(manifest.versions[version].builtFrom).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  test('nothing is served from public/devmode/v that the manifest does not list', () => {
    expect(fs.readdirSync(where.files).sort(compareVersions)).toEqual(versions);
    for (const version of versions) expect(fs.readdirSync(path.dirname(where.file(version))), version).toEqual(['overlay.js']);
  });

  test('versions are listed oldest first', () => {
    expect([...versions].sort(compareVersions)).toEqual(versions);
    expect(latestVersion(manifest)).toBe(versions.at(-1));
  });

  test('every released file is self-contained, and is a plain script, not a module', () => {
    for (const version of versions) expect(forbiddenInBundle(fs.readFileSync(where.file(version), 'utf8')), version).toEqual([]);
  });

  test('git leaves the files alone: no line-ending conversion could change a hash', () => {
    const attrs = execFileSync('git', ['check-attr', 'text', '--', ...versions.map((v) => path.relative(path.join(hub, '..'), where.file(v)))], { cwd: path.join(hub, '..'), encoding: 'utf8' });
    expect(attrs.trim().split('\n')).toEqual(versions.map((v) => `hub/public/devmode/v/${v}/overlay.js: text: unset`));
  });

  test('the package pins the newest release: its address, its hash, and its version', () => {
    const latest = latestVersion(manifest)!;
    expect(OVERLAY_VERSION).toBe(latest);
    expect(OVERLAY_INTEGRITY).toBe(manifest.versions[latest].integrity);
    expect(OVERLAY_ORIGIN).toBe('https://os.krnl.studio');
    expect(OVERLAY_PATH).toBe(`/devmode/v/${latest}/overlay.js`);
    expect((JSON.parse(fs.readFileSync(where.packageJson, 'utf8')) as { version: string }).version).toBe(latest);
    expect((JSON.parse(fs.readFileSync(where.packageLock, 'utf8')) as { version: string; packages: Record<string, { version: string }> }).packages[''].version).toBe(latest);
  });
});

describe('the release script', () => {
  const made: string[] = [];
  afterAll(() => made.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  /** A copy of the released state in a scratch folder: hub/ with the overlays and manifest, and the package. */
  function scratch() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devmode-release-'));
    made.push(root);
    const copy = (from: string, to: string) => {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
    };
    copy(where.files, path.join(root, 'hub/public/devmode/v'));
    copy(where.manifest, path.join(root, 'hub/src/devmode/releases.json'));
    copy(where.pinned, path.join(root, 'packages/devmode/src/pinned.ts'));
    copy(where.packageJson, path.join(root, 'packages/devmode/package.json'));
    copy(where.packageLock, path.join(root, 'packages/devmode/package-lock.json'));
    return path.join(root, 'hub');
  }
  const snapshot = (h: string) => ({
    manifest: fs.readFileSync(layout(h).manifest, 'utf8'),
    files: Object.fromEntries(fs.readdirSync(layout(h).files).map((v) => [v, fs.readFileSync(layout(h).file(v), 'utf8')])),
    pinned: fs.readFileSync(layout(h).pinned, 'utf8'),
    pkg: fs.readFileSync(layout(h).packageJson, 'utf8'),
  });

  test('refuses a version that is already released, and changes nothing', async () => {
    const h = scratch();
    const before = snapshot(h);
    await expect(releaseOverlay({ hub: h, source: hub, version: versions[0], commit: COMMIT })).rejects.toThrow(/already released and never changes/);
    expect(snapshot(h)).toEqual(before);
  });

  test('refuses a version whose folder is there, even if the manifest does not list it', async () => {
    const h = scratch();
    fs.mkdirSync(path.dirname(layout(h).file(LATER)), { recursive: true });
    fs.writeFileSync(layout(h).file(LATER), 'not the real file');
    const before = snapshot(h);
    await expect(releaseOverlay({ hub: h, source: hub, version: LATER, commit: COMMIT })).rejects.toThrow(/already released/);
    expect(fs.readFileSync(layout(h).file(LATER), 'utf8')).toBe('not the real file');
    expect(snapshot(h).manifest).toBe(before.manifest);
  });

  test('refuses a version that is not newer, or is not a plain x.y.z', async () => {
    const h = scratch();
    const before = snapshot(h);
    await expect(releaseOverlay({ hub: h, source: hub, version: '0.1.9', commit: COMMIT })).rejects.toThrow(/not newer/);
    for (const bad of ['0.2', `v${NEXT}`, `${NEXT}-rc.1`, `${NEXT}+build`, `../${NEXT}`, `${NEXT}/../../x`, '01.2.3', ''])
      await expect(releaseOverlay({ hub: h, source: hub, version: bad, commit: COMMIT }), bad).rejects.toThrow(/not a version/);
    await expect(releaseOverlay({ hub: h, source: hub, version: NEXT, commit: 'HEAD' })).rejects.toThrow(/commit/);
    expect(snapshot(h)).toEqual(before);
  });

  test('releases a new version beside the old ones: its file, hash, pinned constants and package version', async () => {
    const h = scratch();
    const before = snapshot(h);
    const done = await releaseOverlay({ hub: h, source: hub, version: NEXT, commit: COMMIT });
    const after = snapshot(h);
    // The new file is what was hashed, and the old ones were not touched.
    expect(integrityOf(fs.readFileSync(layout(h).file(NEXT)))).toBe(done.integrity);
    for (const v of versions) expect(after.files[v], v).toBe(before.files[v]);
    const listed = readManifest(h);
    expect(Object.keys(listed.versions)).toEqual([...versions, NEXT]);
    for (const v of versions) expect(listed.versions[v], v).toEqual(manifest.versions[v]);
    expect(listed.versions[NEXT]).toEqual({ integrity: done.integrity, builtFrom: COMMIT });
    expect(after.pinned).toContain(`OVERLAY_VERSION = '${NEXT}'`);
    expect(after.pinned).toContain(`OVERLAY_PATH = '/devmode/v/${NEXT}/overlay.js'`);
    expect(after.pinned).toContain(`OVERLAY_INTEGRITY = '${done.integrity}'`);
    expect((JSON.parse(after.pkg) as { version: string }).version).toBe(NEXT);
    // Only the version line of the package changed.
    expect(after.pkg.replace(NEXT, latestVersion(manifest)!)).toBe(before.pkg);
    // And it cannot be released a second time.
    await expect(releaseOverlay({ hub: h, source: hub, version: NEXT, commit: COMMIT })).rejects.toThrow(/already released/);
  });

  test('refuses an overlay that is not self-contained, and writes nothing', async () => {
    const h = scratch();
    const source = fs.mkdtempSync(path.join(os.tmpdir(), 'devmode-source-'));
    made.push(source);
    fs.mkdirSync(path.join(source, 'src/devmode/embed'), { recursive: true });
    fs.writeFileSync(path.join(source, 'src/devmode/embed/overlay.ts'), 'const s = document.createElement("div"); s.innerHTML = "<b>"; const u = location.hash; (async () => (await import(u)))(); eval("1");\n');
    const before = snapshot(h);
    await expect(releaseOverlay({ hub: h, source, version: NEXT, commit: COMMIT })).rejects.toThrow(/not self-contained: .*dynamic import\(\).*eval\(\)/);
    expect(snapshot(h)).toEqual(before);
  });
});
