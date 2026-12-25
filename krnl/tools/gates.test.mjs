import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const gate = fileURLToPath(new URL('./gates.mjs', import.meta.url));
const repo = 'KRNL-Studio/krnl-os';
const head = '1234567890abcdef';
const at = '2026-11-26T00:00:00Z';
const splitJobs = [
  'core checks (fmt, clippy)', 'core checks (test identities)',
  'core tests', 'core tests (krnl-api 1/2)', 'core tests (krnl-api 2/2)',
];
const passed = (name) => ({ name, status: 'completed', conclusion: 'success', started_at: at, completed_at: at });
const passedJobs = [...splitJobs, 'desktop shell (clippy)', 'windows (check)'].map(passed);
const passedMac = [passed('mac (build, test, desktop smoke)')];

// `mac` is null when Mac check has not run on the head commit.
function runGate(t, jobs, mac = passedMac) {
  const bin = mkdtempSync(join(tmpdir(), 'krnl-gates-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const responses = JSON.parse(process.env.GATE_TEST_RESPONSES);
const command = process.argv.slice(2, 4).join(' ');
if (!Object.hasOwn(responses, command)) throw new Error('Unexpected gh command: ' + command);
process.stdout.write(responses[command]);
`, { mode: 0o755 });

  const responses = {
    'repo view': JSON.stringify({ nameWithOwner: repo }),
    'api graphql': JSON.stringify({ data: { repository: { pullRequest: {
      headRefOid: head, body: '', createdAt: at, commits: { nodes: [] },
    } } } }),
    'api --paginate': 'modified\t.github/workflows/krnl-ci.yml\n',
    [`api repos/${repo}/actions/runs?head_sha=${head}&per_page=100`]: JSON.stringify({
      workflow_runs: [
        { name: 'Core CI', id: 1, created_at: at, run_attempt: 1 },
        ...(mac ? [{ name: 'Mac check', id: 2, created_at: at, run_attempt: 1 }] : []),
      ],
    }),
    [`api repos/${repo}/actions/runs/1/jobs?per_page=100`]: JSON.stringify({ jobs }),
    [`api repos/${repo}/actions/runs/2/jobs?per_page=100`]: JSON.stringify({ jobs: mac }),
  };
  const result = spawnSync(process.execPath, [gate, '451', '--require', 'G0', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH, GATE_TEST_RESPONSES: JSON.stringify(responses) },
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  return { exit: result.status, build: JSON.parse(result.stdout).gates.G0 };
}

test('G0 accepts a completed Core CI run with every split job', (t) => {
  const { exit, build } = runGate(t, passedJobs);
  assert.equal(build.status, 'yes', build.lines.join('\n'));
  assert.equal(exit, 0);
});

for (const name of splitJobs) {
  test(`G0 requires ${name}`, (t) => {
    const missing = runGate(t, passedJobs.filter((job) => job.name !== name));
    assert.equal(missing.build.status, 'no');
    assert.ok(missing.build.lines.some((line) => line.startsWith(`  ${name}: not in this run`)));
    assert.equal(missing.exit, 1);

    const failed = runGate(t, passedJobs.map((job) => job.name === name ? { ...job, conclusion: 'failure' } : job));
    assert.equal(failed.build.status, 'fails');
    assert.ok(failed.build.lines.includes(`  ${name}: failure`));
    assert.equal(failed.exit, 1);
  });
}

test('G0 requires Mac check, which has a workflow of its own', (t) => {
  const missing = runGate(t, passedJobs, null);
  assert.equal(missing.build.status, 'no');
  assert.ok(missing.build.lines.includes('Mac check has not run on 1234567.'));
  assert.equal(missing.exit, 1);

  // GitHub had no Mac.
  const cancelled = runGate(t, passedJobs, [{ ...passedMac[0], conclusion: 'cancelled' }]);
  assert.equal(cancelled.build.status, 'fails');
  assert.ok(cancelled.build.lines.includes('  mac (build, test, desktop smoke): cancelled'));
  assert.equal(cancelled.exit, 1);
});
