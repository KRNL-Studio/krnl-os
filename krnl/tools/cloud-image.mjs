#!/usr/bin/env node
// Builds a KRNL Cloud image on a machine of our own and pushes it to Fly's registry. It deploys nothing.
//
//   node krnl/tools/cloud-image.mjs cloud --host <ssh name>   the control plane (krnl/Dockerfile.cloud)
//   node krnl/tools/cloud-image.mjs core  --host <ssh name>   what every workspace runs (krnl/Dockerfile.serve)
//
// Why not `fly deploy` with a Dockerfile: that builds on Fly's remote builder, which has 4 GB of memory and
// no swap. The build outgrew it. It does not fail there, it stops answering, and flyctl waits for ever.
// This checks first that the machine has room, gives up after a time limit, and notices a lost connection.
//
// The machine needs Docker with buildx, and this computer needs flyctl signed in. The registry login is a
// deploy token for the one app that ends after an hour. It goes over ssh on standard input, into a folder
// made for this build and removed after it.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const IMAGES = {
  cloud: { app: 'krnl-cloud', file: 'krnl/Dockerfile.cloud' },
  core: { app: 'krnl-cloud-core', file: 'krnl/Dockerfile.serve' },
};
export const NEEDS = { memoryGb: 8, diskGb: 12 };
const MINUTES = 40;

export function parseArgs(argv) {
  const [kind, flag, host, ...rest] = argv;
  if (!Object.hasOwn(IMAGES, kind ?? '') || flag !== '--host' || !host || rest.length)
    throw new Error('Usage: node krnl/tools/cloud-image.mjs <cloud|core> --host <ssh name>');
  // It is put on ssh's command line, where a leading dash would be an option.
  if (!/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(host)) throw new Error(`${host} is not an ssh host name`);
  return { kind, host };
}

/** What the machine said it has: cores, free memory in kB, free disk in kB. */
export function readRoom(text) {
  const [cores, memoryKb, diskKb] = text.trim().split(/\s+/).map(Number);
  if (![cores, memoryKb, diskKb].every(Number.isFinite)) throw new Error(`Could not read the machine's room: ${text.trim()}`);
  return { cores, memoryGb: memoryKb / 1024 ** 2, diskGb: diskKb / 1024 ** 2 };
}

/** Refuses a machine the build would choke, and says how many crates to compile at once on one it would not. */
export function planBuild({ cores, memoryGb, diskGb }) {
  const short = [];
  if (memoryGb < NEEDS.memoryGb) short.push(`${memoryGb.toFixed(1)} GB of free memory (needs ${NEEDS.memoryGb})`);
  if (diskGb < NEEDS.diskGb) short.push(`${diskGb.toFixed(1)} GB of free disk (needs ${NEEDS.diskGb})`);
  if (short.length) throw new Error(`Not started: the machine has ${short.join(' and ')}.`);
  // Leave the machine some cores for what else it runs.
  return { jobs: Math.max(2, Math.min(12, cores - 4)) };
}

const ROOM = `echo "$(nproc) $(awk '/^MemAvailable/{print $2}' /proc/meminfo) $(df -Pk "$HOME" | awk 'END{print $4}')"`;

/** The build as the machine runs it. Its own builder, so removing it takes only this build's cache. */
export function buildScript({ dir, app, file, sha, tag, jobs }) {
  return [
    `export DOCKER_CONFIG=${dir}/docker`,
    `cd ${dir}/src`,
    `docker buildx create --name ${builderName(tag)} --driver docker-container >/dev/null`,
    `timeout ${MINUTES}m docker buildx build --builder ${builderName(tag)} --progress plain --provenance=false --push`
      + ` --file ${file} --build-arg KRNL_BUILD_COMMIT=${sha} --build-arg CARGO_BUILD_JOBS=${jobs}`
      + ` --metadata-file ${dir}/image.json --tag registry.fly.io/${app}:${tag} . >&2`,
    `cat ${dir}/image.json`,
  ].join(' && ');
}
// The tag names the kind too: both images of one commit can be built at once.
const builderName = (tag) => `krnl-image-${tag}`;

export async function publish({ kind, host }, run, say = console.error) {
  const { app, file } = IMAGES[kind];
  const ssh = ['ssh', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', host];
  if ((await run(['git', 'status', '--porcelain', '--untracked-files=no'])).trim())
    throw new Error('Not started: this checkout has changes that are not committed, and the image names its commit.');
  const sha = (await run(['git', 'rev-parse', 'HEAD'])).trim();
  const tag = `${kind}-${sha.slice(0, 12)}`;
  const { jobs } = planBuild(readRoom(await run([...ssh, ROOM])));

  const dir = (await run([...ssh, 'umask 077; d=$(mktemp -d "$HOME/krnl-image.XXXXXX") && mkdir "$d/src" "$d/docker" && echo "$d"'])).trim();
  if (!/^\/[\w./-]+\/krnl-image\.\w{6}$/.test(dir)) throw new Error(`The machine gave an unexpected folder: ${dir}`);
  try {
    say(`Building ${file} at ${sha.slice(0, 9)} on ${host}, ${jobs} crates at a time.`);
    await run(['git', 'archive', '--format=tar', 'HEAD'], { into: [...ssh, `tar -x -C ${dir}/src`] });
    await run(['fly', 'tokens', 'create', 'deploy', '--app', app, '--expiry', '1h', '--name', `push ${tag}`], {
      into: [...ssh, `DOCKER_CONFIG=${dir}/docker docker login registry.fly.io --username x --password-stdin >/dev/null 2>&1`],
    });
    const digest = JSON.parse(await run([...ssh, buildScript({ dir, app, file, sha, tag, jobs })], { show: true }))['containerimage.digest'];
    if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) throw new Error(`The build gave no digest: ${digest}`);
    return { tag, reference: `registry.fly.io/${app}@${digest}` };
  } finally {
    await run([...ssh, `DOCKER_CONFIG=${dir}/docker docker buildx rm ${builderName(tag)} >/dev/null 2>&1; rm -rf ${dir}`])
      .catch((e) => say(`Could not clean up ${dir} on ${host}: ${e.message}`));
  }
}

/** Runs a command and gives back what it printed. `into` pipes that to a second command instead. */
function run(command, { into, show } = {}) {
  return new Promise((resolve, reject) => {
    const name = (c) => (c[0] === 'ssh' ? 'a command over ssh' : c.slice(0, 3).join(' '));
    const from = spawn(command[0], command.slice(1), { stdio: ['ignore', 'pipe', show || !into ? 'inherit' : 'pipe'] });
    const last = into ? spawn(into[0], into.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] }) : from;
    let out = '';
    last.stdout.on('data', (d) => (out += d));
    const ended = (child, c) => new Promise((ok, no) => {
      child.on('error', no);
      child.on('close', (code) => (code === 0 ? ok() : no(new Error(`${name(c)} ended with ${code}`))));
    });
    if (into) {
      from.stderr.resume();
      last.stdin.on('error', () => {}); // The second command's exit says why.
      from.stdout.pipe(last.stdin);
    }
    Promise.all(into ? [ended(from, command), ended(last, into)] : [ended(from, command)]).then(() => resolve(out), reject);
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const { tag, reference } = await publish(parseArgs(process.argv.slice(2)), run);
    console.error(`Pushed ${tag}. Nothing is deployed yet.`);
    console.log(reference);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
