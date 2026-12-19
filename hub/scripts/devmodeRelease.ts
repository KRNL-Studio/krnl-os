/* Dev mode's overlay, built once per release and never again (docs/devmode.md, "The overlay is pinned").

   An app that uses dev mode adds the overlay to its page with the file's hash (`integrity`), so the
   file a version names must never change. A release builds it here, commits it under
   `public/devmode/v/<version>/overlay.js`, records its hash in the manifest and writes the address and
   hash into the constants the package's loader pins (`packages/devmode/src/pinned.ts`). Deploys serve
   the committed file as it is and never rebuild it. This module is that release;
   `scripts/devmode-release.ts` is its command line. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ORIGIN } from '../shared/securityHeaders.ts';
import { OVERLAY_ENTRY, VERSION, bundleScript, layout } from './devmodeBundle.ts';
import { forbiddenInBundle } from './devmodeCheck.ts';

export type Release = {
  /** The browser's `integrity` value for the file: sha384, base64. */
  integrity: string;
  /** The commit the file was built from, so a reviewer can check it against that source. */
  builtFrom: string;
};
export type Manifest = { versions: Record<string, Release> };

export const compareVersions = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};

export const integrityOf = (bytes: Uint8Array | string) => `sha384-${createHash('sha384').update(bytes).digest('base64')}`;

export function readManifest(hub: string): Manifest {
  const file = layout(hub).manifest;
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest) : { versions: {} };
}

export const latestVersion = (manifest: Manifest) => Object.keys(manifest.versions).sort(compareVersions).at(-1) ?? null;

/** The constants the loader pins: written by a release, read by nothing else. */
export function pinnedSource(version: string, release: Release) {
  return `/* Written by \`npm run devmode:release\` (hub/scripts/devmodeRelease.ts). Do not edit by hand.
   The overlay that version ${version} of this package loads: one file, which never changes, and the hash
   the browser checks it against before it runs. A test keeps these in step with the manifest. */
export const OVERLAY_VERSION = '${version}';
export const OVERLAY_ORIGIN = '${APP_ORIGIN}';
export const OVERLAY_PATH = '/devmode/v/${version}/overlay.js';
export const OVERLAY_INTEGRITY = '${release.integrity}';
`;
}

export type ReleaseOptions = {
  /** The hub folder the release is written into. */
  hub: string;
  /** Where the overlay's source is, when not in `hub` (tests). */
  source?: string;
  version: string;
  /** The commit being built from (the working tree must be clean; the command line checks). */
  commit: string;
};

/** Sets the first `count` "version" fields of a package file: the package's own, and in a lock file its copy under "packages". */
function setVersion(file: string, version: string, count: number) {
  if (!fs.existsSync(file)) return;
  let seen = 0;
  const text = fs.readFileSync(file, 'utf8').replace(/("version": ")[^"]*(")/g, (all, a: string, b: string) => (++seen <= count ? `${a}${version}${b}` : all));
  fs.writeFileSync(file, text);
}

/** Builds the overlay once and records it. Refuses a version that exists, or that is not newer. */
export async function releaseOverlay({ hub, source = hub, version, commit }: ReleaseOptions) {
  if (!VERSION.test(version)) throw new Error(`"${version}" is not a version: use x.y.z, such as 0.2.0`);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('A release names the commit it is built from');
  const where = layout(hub);
  const manifest = readManifest(hub);
  const newest = latestVersion(manifest);
  const fileDir = path.dirname(where.file(version));
  if (manifest.versions[version] || fs.existsSync(fileDir))
    throw new Error(`Version ${version} is already released and never changes. Release a new version instead.`);
  if (newest && compareVersions(version, newest) <= 0) throw new Error(`Version ${version} is not newer than ${newest}`);

  const { code } = await bundleScript(path.join(source, OVERLAY_ENTRY));
  const bad = forbiddenInBundle(code);
  if (bad.length) throw new Error(`The overlay is not self-contained: ${bad.map((v) => `${v.what} at ${v.at}`).join('; ')}`);

  const release: Release = { integrity: integrityOf(code), builtFrom: commit };
  fs.mkdirSync(fileDir, { recursive: true });
  // 'wx': never over a file that is there.
  fs.writeFileSync(where.file(version), code, { flag: 'wx' });
  const entries: [string, Release][] = [...Object.entries(manifest.versions), [version, release]];
  const versions = Object.fromEntries(entries.sort(([a], [b]) => compareVersions(a, b)));
  fs.writeFileSync(where.manifest, `${JSON.stringify({ versions }, null, 2)}\n`);
  fs.mkdirSync(path.dirname(where.pinned), { recursive: true });
  fs.writeFileSync(where.pinned, pinnedSource(version, release));
  // The package's version is its overlay's version. Edited as text, so the files keep their layout.
  setVersion(where.packageJson, version, 1);
  setVersion(where.packageLock, version, 2);
  return { version, file: where.file(version), bytes: Buffer.byteLength(code), ...release };
}
