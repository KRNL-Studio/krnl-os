// Ship to production in the right order: the Convex backend first (the site may call a
// function that is new), then the site. `npm run deploy:dev` pushes only to your dev deployment.
import { spawnSync } from 'node:child_process';

const env = { ...process.env, VERCEL_PROJECT_PRODUCTION_URL: process.env.VERCEL_PROJECT_PRODUCTION_URL || 'atlas.krnl.studio' };
const run = (cmd, args) => {
  console.log(`\n> ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', env, shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error(`\n${cmd} failed; nothing further was deployed.`);
    process.exit(r.status ?? 1);
  }
};

run('npx', ['convex', 'deploy', '--yes']);
run('npx', ['vercel', 'deploy', '--prod', '--yes']);
