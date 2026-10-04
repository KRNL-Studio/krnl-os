// Ship to production in the right order: the database's tables and indexes first (the
// new code may read an index that is new), then the site and its API.
//   ATLAS_DATABASE_URL=... npm run deploy      (vault: Atlas → ATLAS_DATABASE_URL)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Without a link, `vercel deploy` would quietly create a new project named after this folder.
if (!existsSync('.vercel/project.json')) {
  console.error('This folder is not linked to the Vercel project. Run: vercel link --project atlas --scope rohit-krnl');
  process.exit(1);
}
const run = (cmd, args) => {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`\n${cmd} failed; nothing further was deployed.`);
    process.exit(r.status ?? 1);
  }
};

if (process.env.ATLAS_DATABASE_URL) run('npx', ['tsx', 'scripts/migrate-db.ts']);
else console.warn('ATLAS_DATABASE_URL is not set: skipping the database migration (fine if the schema did not change).');
run('npx', ['vercel', 'deploy', '--prod', '--yes']);
