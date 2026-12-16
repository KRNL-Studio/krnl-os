#!/usr/bin/env node
/* For the rehearsal only (rehearse.sh): restarts the verify skill's running legacy app with its writes frozen
   (ATLAS_WRITE_FREEZE=1) or not, on the same port and the same seeded schema, as a redeploy with the
   variable set or unset does in production. The verify skill's own `up` cannot start it frozen: it seeds
   through the API, and a frozen app refuses that.

     node krnl/tools/cutover/rehearse-legacy.mjs freeze | unfreeze

   It stops only the process group the verify skill started (its state names it), and refuses a database that
   is not on this machine, as the skill does. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { serverEnvironment } from '../../../.claude/skills/verify/environment.mjs';

const root = fs.realpathSync(path.resolve(import.meta.dirname, '../../..'));
const hub = path.join(root, 'hub');
// As atlas-verify.mjs names them.
const key = createHash('sha1').update(root).digest('hex').slice(0, 8);
const stateFile = path.join(root, '.verify', 'state.json');
const database = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

const command = process.argv[2];
if (command !== 'freeze' && command !== 'unfreeze') {
  console.error('usage: rehearse-legacy.mjs freeze | unfreeze');
  process.exit(2);
}
if (!fs.existsSync(stateFile)) throw new Error('no verify instance is running: atlas-verify.mjs up first');
const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
if (!s.schema || s.preview || s.built) throw new Error('the verify instance must be the plain app (atlas-verify.mjs up)');

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok, what) => {
  for (let i = 0; i < 600; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`gave up waiting for ${what}`);
};

if (alive(s.pid)) {
  try {
    process.kill(-s.pid, 'SIGTERM');
  } catch {
    process.kill(s.pid, 'SIGTERM');
  }
  await until(() => !alive(s.pid), 'the app to stop');
}
await until(async () => !(await fetch(s.url).then(() => true, () => false)), 'the port to be free');

const env = serverEnvironment(process.env, { database, schema: s.schema, user: s.user, port: s.port, key });
if (command === 'freeze') env.ATLAS_WRITE_FREEZE = '1';
const log = fs.openSync(s.log, 'a');
const child = spawn(
  process.execPath,
  [path.join(hub, 'node_modules/vite/bin/vite.js'), '--config', 'vite.verify.config.ts', '--port', String(s.port), '--strictPort', '--host', '127.0.0.1'],
  { cwd: hub, env, detached: true, stdio: ['ignore', log, log] },
);
child.unref();
fs.writeFileSync(stateFile, JSON.stringify({ ...s, pid: child.pid, frozen: command === 'freeze' }, null, 2));
await until(async () => (await fetch(`${s.url}/api/health`).catch(() => null))?.ok === true, '/api/health');
const health = await (await fetch(`${s.url}/api/health`)).json();
console.log(JSON.stringify({ restarted: s.url, frozen: health.frozen === true }));
if ((health.frozen === true) !== (command === 'freeze')) process.exit(1);
