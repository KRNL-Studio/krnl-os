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
const splitJobs = ['core checks (fmt, clippy)', 'core tests'];
const passedJobs = [...splitJobs, 'desktop shell (clippy)', 'mac (build, test)', 'windows (check)'].map((name) => ({
  name, status: 'completed', conclusion: 'success', started_at: at, completed_at: at,
}));

function runGate(t, jobs, extraRuns = []) {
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
      workflow_runs: [{ name: 'Core CI', id: 1, created_at: at, run_attempt: 1 }, ...extraRuns],
    }),
    [`api repos/${repo}/actions/runs/1/jobs?per_page=100`]: JSON.stringify({ jobs }),
  };
  const result = spawnSync(process.execPath, [gate, '451', '--require', 'G0', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: bin + delimiter + process.env.PATH, GATE_TEST_RESPONSES: JSON.stringify(responses) },
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  return { exit: result.status, build: JSON.parse(result.stdout).gates.G0 };
}

test('G0 accepts a completed Core CI run with both split jobs', (t) => {
  const { exit, build } = runGate(t, passedJobs);
  assert.equal(build.status, 'yes', build.lines.join('\n'));
  assert.equal(exit, 0);
});

test('G0 uses the normal Core CI result when a newer run is a linker trial', (t) => {
  const trial = { name: 'Core CI', display_title: 'Core CI mold trial', id: 2, created_at: '2026-11-26T01:00:00Z' };
  const { exit, build } = runGate(t, passedJobs, [trial]);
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
