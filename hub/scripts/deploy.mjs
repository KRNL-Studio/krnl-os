// Ship to production in the right order: check the configuration (a missing variable stops
// here, before anything changes), sign the agent kit (a bad key stops here too), then the
// database's tables and indexes (the new code may read an index that is new), then the site, its
// API and the kit, then a check that devices accept the kit and that the site is configured.
//   vault inject Atlas .env.deploy --format shell && . ./.env.deploy && rm .env.deploy
//   npm run deploy      (docs/go-live.md)
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { STAMP_FILE } from './build-commit.mjs';

// Without a link, `vercel deploy` would quietly create a new project named after this folder.
if (!existsSync('.vercel/project.json')) {
  console.error('This folder is not linked to the Vercel project. Run: vercel link --project atlas --scope rohit-krnl');
  process.exit(1);
}
// Devices update themselves only to a signed kit, so a deploy without the key would leave them behind.
if (!process.env.ATLAS_KIT_SIGNING_KEY) {
  console.error('ATLAS_KIT_SIGNING_KEY is not set, so the agent kit cannot be signed. Inject it from the vault:\n  vault inject Atlas .env.deploy --format shell');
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

// A server missing a variable, or holding an unusable dev mode key, fails here and not for people.
run('npx', ['tsx', 'scripts/check-config.ts']);

// `npm run deploy -- --rotate` ships a kit pinning a new key, signed with the old one (docs/go-live.md).
const ROTATE = process.argv.includes('--rotate');
run('node', ['scripts/kit-sign.mjs', ...(ROTATE ? ['--rotate'] : [])]);
if (process.env.ATLAS_DATABASE_URL) run('npx', ['tsx', 'scripts/migrate-db.ts']);
else console.warn('ATLAS_DATABASE_URL is not set: skipping the database migration. Run `npm run db:migrate` first if this release adds an index or an engine table (server/engine/sql.ts), or writes that need them fail.');
// The upload has no .git, so the server build cannot ask which commit it is: say so in a file it reads.
// "-dirty" means files in hub/ differ from that commit.
const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
const head = git('rev-parse', 'HEAD');
if (head.status === 0) {
  const dirty = git('status', '--porcelain', '--', '.').stdout.trim() !== '';
  writeFileSync(STAMP_FILE, head.stdout.trim() + (dirty ? '-dirty' : ''));
} else console.warn('Could not read the git commit, so /api/health will not say which commit is live.');
run('npx', ['vercel', 'deploy', '--prod', '--yes']);

// What every device checks before updating itself: kit.json signed with the pinned key, every file matching.
const SITE = process.env.ATLAS_PUBLIC_URL || 'https://os.krnl.studio';
if (ROTATE) console.log(`\nRotating: not checking the kit, which is signed with the previous key (node scripts/smoke.mjs ${SITE} --kit)`);
else {
  console.log(`\n> node scripts/smoke.mjs ${SITE} --kit`);
  const r = spawnSync('node', ['scripts/smoke.mjs', SITE, '--kit'], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error('\nThe site is deployed, but devices will refuse its agent kit (above). Fix it and deploy again.');
    process.exit(1);
  }
}

// Vercel's variables are not the vault's: ask the site just deployed what it is running with.
console.log(`\n> npx tsx scripts/check-config.ts --live ${SITE}`);
const live = spawnSync('npx', ['tsx', 'scripts/check-config.ts', '--live', SITE], { stdio: 'inherit' });
if (live.status !== 0) {
  console.error('\nThe site is deployed, but its own configuration has the problem above. Fix the Vercel environment and deploy again.');
  process.exit(1);
}
