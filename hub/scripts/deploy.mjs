// Ship to production in the right order: sign the agent kit (a bad key stops here, before
// anything changes), then the database's tables and indexes (the new code may read an index
// that is new), then the site, its API and the kit, then a check that devices accept the kit.
//   ATLAS_DATABASE_URL=... ATLAS_KIT_SIGNING_KEY=... npm run deploy      (vault: Atlas)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Without a link, `vercel deploy` would quietly create a new project named after this folder.
if (!existsSync('.vercel/project.json')) {
  console.error('This folder is not linked to the Vercel project. Run: vercel link --project atlas --scope rohit-krnl');
  process.exit(1);
}
// Devices update themselves only to a signed kit, so a deploy without the key would leave them behind.
if (!process.env.ATLAS_KIT_SIGNING_KEY) {
  console.error('ATLAS_KIT_SIGNING_KEY is not set, so the agent kit cannot be signed. Inject it from the vault:\n  vault inject Atlas .env.deploy --keys ATLAS_DATABASE_URL,ATLAS_KIT_SIGNING_KEY --format shell');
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

// `npm run deploy -- --rotate` ships a kit pinning a new key, signed with the old one (docs/go-live.md).
const ROTATE = process.argv.includes('--rotate');
run('node', ['scripts/kit-sign.mjs', ...(ROTATE ? ['--rotate'] : [])]);
if (process.env.ATLAS_DATABASE_URL) run('npx', ['tsx', 'scripts/migrate-db.ts']);
else console.warn('ATLAS_DATABASE_URL is not set: skipping the database migration. Run `npm run db:migrate` first if this release adds an index or an engine table (server/engine/sql.ts), or writes that need them fail.');
run('npx', ['vercel', 'deploy', '--prod', '--yes']);

// What every device checks before updating itself: kit.json signed with the pinned key, every file matching.
const SITE = process.env.ATLAS_PUBLIC_URL || 'https://atlas.krnl.studio';
if (ROTATE) console.log(`\nRotating: not checking the kit, which is signed with the previous key (node scripts/smoke.mjs ${SITE} --kit)`);
else {
  console.log(`\n> node scripts/smoke.mjs ${SITE} --kit`);
  const r = spawnSync('node', ['scripts/smoke.mjs', SITE, '--kit'], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('\nThe site is deployed, but devices will refuse its agent kit (above). Fix it and deploy again.');
    process.exit(1);
  }
}
