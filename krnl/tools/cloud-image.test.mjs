import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildScript, IMAGES, parseArgs, planBuild, publish, readRoom } from './cloud-image.mjs';

const SHA = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;
const FOLDER = '/home/builder/krnl-image.Ab12Cd';
const GB = 1024 ** 2;

/** Stands in for this computer and the machine. `answers` changes what one step gives back. */
function machine(answers = {}) {
  const calls = [];
  const run = async (command, options = {}) => {
    const line = command.join(' ');
    calls.push({ line, into: options.into?.join(' ') });
    const step = line.startsWith('git status') ? 'status' : line.startsWith('git rev-parse') ? 'sha'
      : line.startsWith('git archive') ? 'source' : line.startsWith('fly tokens') ? 'token'
      : line.includes('MemAvailable') ? 'room' : line.includes('mktemp') ? 'folder'
      : line.includes('buildx build') ? 'build' : line.includes('buildx rm') ? 'clean' : assert.fail(`unexpected: ${line}`);
    const usual = { status: '', sha: `${SHA}\n`, room: `20 ${15 * GB} ${40 * GB}\n`, folder: `${FOLDER}\n`, source: '', token: '',
      build: JSON.stringify({ 'containerimage.digest': DIGEST }), clean: '' };
    const answer = step in answers ? answers[step] : usual[step];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, run, steps: (text) => calls.filter((c) => c.line.includes(text)) };
}
const quiet = () => {};

test('a machine with 4 GB is refused before anything is sent to it', async () => {
  const m = machine({ room: `4 ${4 * GB} ${40 * GB}` });
  await assert.rejects(publish({ kind: 'cloud', host: 'box' }, m.run, quiet), /4\.0 GB of free memory \(needs 8\)/);
  assert.deepEqual([m.steps('mktemp').length, m.steps('git archive').length, m.steps('fly tokens').length], [0, 0, 0]);
});

test('a machine short of disk is refused, and an unreadable answer is not taken for room', () => {
  assert.throws(() => planBuild(readRoom(`20 ${16 * GB} ${5 * GB}`)), /5\.0 GB of free disk/);
  assert.throws(() => readRoom('sh: nproc: not found'), /Could not read/);
});

test('it compiles as many crates at once as the machine can spare', () => {
  const jobs = (cores) => planBuild({ cores, memoryGb: 16, diskGb: 40 }).jobs;
  assert.deepEqual([jobs(2), jobs(8), jobs(20)], [2, 4, 12]);
});

test('it pushes the commit it was run from and gives the digest', async () => {
  const m = machine();
  assert.deepEqual(await publish({ kind: 'cloud', host: 'box' }, m.run, quiet),
    { tag: `cloud-${'a'.repeat(12)}`, reference: `registry.fly.io/krnl-cloud@${DIGEST}` });
  const [build] = m.steps('buildx build');
  for (const part of [`KRNL_BUILD_COMMIT=${SHA}`, '--file krnl/Dockerfile.cloud', 'timeout 40m', 'ServerAliveInterval=15']) assert.ok(build.line.includes(part), part);
});

test('the token is for the one app, ends after an hour and is never on a command line', async () => {
  const m = machine();
  await publish({ kind: 'core', host: 'box' }, m.run, quiet);
  const [token] = m.steps('fly tokens');
  assert.match(token.line, /--app krnl-cloud-core --expiry 1h/);
  assert.match(token.into, /DOCKER_CONFIG=\S+\/docker docker login registry\.fly\.io --username x --password-stdin/);
});

test('changes that are not committed stop it', async () => {
  const m = machine({ status: ' M krnl/Cargo.toml\n' });
  await assert.rejects(publish({ kind: 'cloud', host: 'box' }, m.run, quiet), /not committed/);
  assert.equal(m.calls.length, 1);
});

for (const [name, answers] of Object.entries({
  'a build that fails or runs out of time': { build: new Error('a command over ssh ended with 124') },
  'a refused login': { token: new Error('a command over ssh ended with 1') },
  'a build with no digest': { build: '{}' },
}))
  test(`${name} is an error, and the login and the source are still removed`, async () => {
    const m = machine(answers);
    await assert.rejects(publish({ kind: 'cloud', host: 'box' }, m.run, quiet));
    assert.ok(m.calls.at(-1).line.endsWith(`rm -rf ${FOLDER}`));
  });

test('it removes only a folder it made', async () => {
  const m = machine({ folder: '/home/builder\n' });
  await assert.rejects(publish({ kind: 'cloud', host: 'box' }, m.run, quiet), /unexpected folder/);
  assert.equal(m.steps('rm -rf').length, 0);
});

test('both images of one commit can be built at once: cleaning up after one leaves the other its builder', async () => {
  const builders = async (kind) => {
    const m = machine();
    await publish({ kind, host: 'box' }, m.run, quiet);
    const built = m.steps('buildx build')[0].line.match(/--builder (\S+)/)[1];
    assert.ok(m.steps('buildx rm')[0].line.includes(`buildx rm ${built} `), 'it cleans up the builder it used');
    return built;
  };
  assert.notEqual(await builders('cloud'), await builders('core'));
});

test('each image is built from its own recipe, and only known ones can be asked for', () => {
  for (const [kind, { app, file }] of Object.entries(IMAGES))
    assert.ok(buildScript({ dir: FOLDER, app, file, sha: SHA, tag: `${kind}-1`, jobs: 4 }).includes(`--file ${file} `));
  assert.deepEqual(parseArgs(['cloud', '--host', 'krnl-01']), { kind: 'cloud', host: 'krnl-01' });
  for (const bad of [[], ['cloud'], ['web', '--host', 'a'], ['cloud', '--host', '-oProxyCommand=x'], ['toString', '--host', 'a']])
    assert.throws(() => parseArgs(bad));
});
