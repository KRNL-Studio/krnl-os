// Makes the front door's tunnel and gives both ends their secrets (docs/cloud-deploy.md, "The front door").
// Run it again to change the key. Nothing secret is printed. It needs `wrangler login` and `fly auth login`.
//
//   node set-up.mjs <Cloudflare account id>
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const NAME = 'krnl-cloud';
const TUNNEL_HOST = 'way-in.krnlcloud.app';
const LISTENER = 'http://127.0.0.1:8081'; // krnl/crates/krnl-cloud/src/door.rs
const account = process.argv[2];
if (!/^[0-9a-f]{32}$/.test(account ?? '')) throw new Error('Usage: node set-up.mjs <Cloudflare account id>');

function run(command, args, input) {
  const done = spawnSync(command, args, {
    cwd: import.meta.dirname, input, encoding: 'utf8', env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account },
  });
  if (done.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(' ')} ended with ${done.status}`);
}

run('npx', ['wrangler', 'tunnel', 'list']); // renews wrangler's own sign-in
const saved = readFileSync(process.env.WRANGLER_CONFIG ?? `${homedir()}/Library/Preferences/.wrangler/config/default.toml`, 'utf8');
const bearer = /^oauth_token\s*=\s*"([^"]+)"/m.exec(saved)?.[1];

async function cloudflare(path, method = 'GET', body) {
  const answer = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/cfd_tunnel${path}`, {
    method, body: body && JSON.stringify(body), headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  });
  const said = await answer.json();
  if (!said.success) throw new Error(`Cloudflare refused ${method} ${path}: ${JSON.stringify(said.errors)}`);
  return said.result;
}

const [found] = await cloudflare(`?name=${NAME}&is_deleted=false`);
const tunnel = found ?? (await cloudflare('', 'POST', { name: NAME, config_src: 'cloudflare' }));
await cloudflare(`/${tunnel.id}/configurations`, 'PUT', {
  config: { ingress: [{ hostname: TUNNEL_HOST, service: LISTENER }, { service: 'http_status:404' }] },
});

const key = randomBytes(32).toString('hex');
const token = await cloudflare(`/${tunnel.id}/token`);
run('fly', ['secrets', 'import', '--stage', '-a', 'krnl-cloud'], `KRNL_CLOUD_DOOR_KEY=${key}\nKRNL_CLOUD_DOOR_TUNNEL_TOKEN=${token}\n`);
run('npx', ['wrangler', 'pages', 'secret', 'put', 'DOOR_KEY', '--project-name', 'krnl-cloud-door'], key);
console.log(`Tunnel ${NAME} (${tunnel.id}) is ready. Its record: ${TUNNEL_HOST} CNAME ${tunnel.id}.cfargotunnel.com, proxied.`);
console.log('Both secrets are staged. Deploy the control plane, then the worker.');
