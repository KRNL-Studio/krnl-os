/* Starts this checkout's verify instance (the real app on the local test Postgres, signed in and seeded) unless one
   is already running and healthy, and stops it after the run if it started it. SCREENS_BUILT=1 serves the built
   bundles (`up --built`), as CI does: faster page loads than the dev server's hundreds of modules. */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const hub = path.resolve(import.meta.dirname, '../..');
const verify = path.resolve(hub, '../.claude/skills/verify/atlas-verify.mjs');
const stateFile = path.resolve(hub, '../.verify/state.json');

export default async function globalSetup() {
  const healthy = spawnSync(process.execPath, [verify, 'doctor'], { stdio: 'ignore' }).status === 0;
  if (healthy) {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (state.preview)
      throw new Error(
        'the instance running for this checkout is the design preview: run atlas-verify.mjs down, then test again',
      );
    console.log(`Using the instance already running on ${state.url}; it stays up after the run.`);
    return undefined;
  }
  execFileSync(process.execPath, [verify, 'up', ...(process.env.SCREENS_BUILT ? ['--built'] : [])], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  console.log(`Started ${JSON.parse(fs.readFileSync(stateFile, 'utf8')).url} for this run.`);
  return async () => {
    if (process.env.SCREENS_KEEP)
      return console.log('SCREENS_KEEP is set: the instance stays up (atlas-verify.mjs down stops it).');
    execFileSync(process.execPath, [verify, 'down'], { stdio: ['ignore', 'ignore', 'inherit'] });
  };
}
