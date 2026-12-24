/* Dev mode's scripts as the dev server, `vite build` and a release build them (docs/devmode.md). Kept
   apart from the release module so the dev server does not load the TypeScript compiler to start. */
import path from 'node:path';
import { build, type Plugin } from 'esbuild';

/** Where the overlay's source starts. */
export const OVERLAY_ENTRY = 'src/devmode/embed/overlay.ts';

/** What `bundleScript` makes: the code, and the source files it was made from (relative to the hub). */
export type Bundle = { code: string; inputs: string[] };

/** convex says that none of its files does anything by being loaded, but in a package.json that a nearer one hides from the bundler. */
const unusedConvex: Plugin = {
  name: 'unused-convex',
  setup(build) {
    build.onResolve({ filter: /^(?:convex\/|\.)/ }, async ({ path: file, pluginData, ...from }) => {
      if (pluginData === unusedConvex || !(file.startsWith('convex/') || /[\\/]node_modules[\\/]convex[\\/]/.test(from.importer))) return;
      return { ...(await build.resolve(file, { ...from, pluginData: unusedConvex })), sideEffects: false };
    });
  },
};

/** One self-contained browser script. The same build makes the unversioned scripts and the release.
 *  `Worker` is defined away: the screenshot library can start one, and the overlay never gives it a
 *  script to run, so the bundle has no way to load code from anywhere else. */
export async function bundleScript(entry: string, minify = true): Promise<Bundle> {
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'es2020',
    minify,
    legalComments: 'none',
    logLevel: 'silent',
    metafile: true,
    define: { Worker: 'undefined', SharedWorker: 'undefined' },
    plugins: [unusedConvex],
  });
  return { code: out.outputFiles[0].text, inputs: Object.keys(out.metafile.inputs) };
}

/** Released versions are plain x.y.z: the version is part of an address that is cached for a year. */
export const VERSION = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/;

/** Where things live, from the hub folder. */
export function layout(hub: string) {
  const repo = path.resolve(hub, '..');
  return {
    manifest: path.join(hub, 'src/devmode/releases.json'),
    files: path.join(hub, 'public/devmode/v'),
    file: (version: string) => path.join(hub, 'public/devmode/v', version, 'overlay.js'),
    pinned: path.join(repo, 'packages/devmode/src/pinned.ts'),
    packageJson: path.join(repo, 'packages/devmode/package.json'),
    packageLock: path.join(repo, 'packages/devmode/package-lock.json'),
  };
}

