// Release dev mode's overlay: build it once, commit it under public/devmode/v/<version>/, record its
// hash and pin it in the package (docs/devmode.md, "Releasing"). A released version never changes, so this
// refuses a version that exists. It does not publish anything to npm.
//   npm run devmode:release -- 0.2.0
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { releaseOverlay } from '../scripts/devmodeRelease';

const version = process.argv[2];
if (!version) {
  console.error('Usage: npm run devmode:release -- <version>   (for example 0.2.0)');
  process.exit(1);
}
const hub = path.resolve(import.meta.dirname, '..');
const git = (...args: string[]) => execFileSync('git', args, { cwd: hub, encoding: 'utf8' }).trim();

// The manifest names the commit the file was built from, so that commit has to be the source built.
if (git('status', '--porcelain', '--untracked-files=no')) {
  console.error('Commit your changes first: a release names the commit it is built from.');
  process.exit(1);
}

try {
  const done = await releaseOverlay({ hub, version, commit: git('rev-parse', 'HEAD') });
  console.log(`Released dev mode ${done.version}: ${done.bytes} bytes, ${done.integrity}`);
  console.log('Commit hub/public/devmode, hub/src/devmode/releases.json and packages/devmode in one commit.');
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
