// .github/workflows/uptime.yml: ships manual-only, needs nothing private, and opens, updates and closes the
// outage issue as it says. The steps' own shell scripts run here against stand-ins for `gh`, `curl` and
// `sleep` that note what they were asked; nothing reaches the network or GitHub.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { GH_STAND_IN, stepScript, workflowText } from './workflowSteps';

const FILE = 'uptime.yml';
const HEALTH = 'https://os.krnl.studio/api/health';
const TRUE_DEEP = 'https://true.krnl.studio/api/health?deep=1';
const CHANGES = 'https://changes.krnl.studio';
const RUN_URL = 'https://github.com/krnl/atlas/actions/runs/42';

let dir: string;
let state: string;
const put = (name: string, value: string) => writeFileSync(join(state, name), value);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'krnl-uptime-test-'));
  state = join(dir, 'state');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(state);
  const stand = (name: string, script: string) => {
    writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${script}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  stand('sleep', 'exit 0');
  // Fails for the addresses in $FAILING (a space separated list). The address is the last argument.
  stand(
    'curl',
    'url="${@: -1}"\necho "$url" >> "$STATE/curl"\ncase " $FAILING " in *" $url "*) exit 22;; esac\nexit 0',
  );
  // Answers from files in $STATE, like the GitHub CLI would from the API, and notes every call as JSON.
  stand('gh', GH_STAND_IN);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  for (const name of ['curl', 'gh']) put(name, '');
  put('open', '');
  put('previous', '');
  put('body', '');
  put('comments', '[]');
});

const run = (step: string, env: Record<string, string>) => {
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-e', '-c', stepScript(FILE, step)], {
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      STATE: state,
      GITHUB_OUTPUT: output,
      GITHUB_WORKFLOW: 'Uptime',
      ...env,
    },
    encoding: 'utf8',
  });
  return { status: result.status, out: result.stdout + result.stderr, output: readFileSync(output, 'utf8').trim() };
};

const probe = (failing: string[] = []) =>
  run('Check the addresses', { TARGETS: `${HEALTH}\n${CHANGES}\n`, FAILING: failing.join(' ') });
const report = (down: string[]) => run('Open, update or close the outage issue', { DOWN: down.join(','), RUN_URL });
const calls = (): string[][] =>
  readFileSync(join(state, 'gh'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
/** What was changed on GitHub: issue create, comment and close. */
const changes = () => calls().filter(([a, b]) => a === 'issue' && ['create', 'comment', 'close'].includes(b));
const flag = (call: string[], name: string) => call[call.indexOf(name) + 1];

test('it ships manual-only, with the schedule commented out and the reason given', () => {
  const text = workflowText(FILE);
  expect(text).toMatch(/^on:\n {2}workflow_dispatch:\n(?: {4}.*\n)+ {2}# schedule:\n {2}# {3}- cron: '\*\/15 \* \* \* \*'\n/m);
  expect(text).not.toMatch(/^\s*schedule:/m);
  expect(text).not.toMatch(/^\s*-\s*cron:/m);
  expect(text).toMatch(/minutes a month/);
});

test('a run started by hand can check one more address, to prove an outage opens the issue (KOB-39)', () => {
  const text = workflowText(FILE);
  expect(text).toMatch(/^ {4}inputs:\n {6}also_check:\n(?: {8}.*\n)*? {8}required: false\n/m);
  expect(text).toContain(`${HEALTH}\n        ${CHANGES}\n        ${TRUE_DEEP}\n        \${{ inputs.also_check }}\n`);
  // The address the input adds is checked like the others, and an empty one (a run without it) is skipped.
  const dead = 'https://dead.example.invalid';
  const extra = run('Check the addresses', { TARGETS: `${HEALTH}\n${CHANGES}\n${dead}\n`, FAILING: dead });
  expect(extra.output).toBe(`down=${dead}`);
  const none = run('Check the addresses', { TARGETS: `${HEALTH}\n${CHANGES}\n\n`, FAILING: '' });
  expect(none.output).toBe('down=');
});

test('it needs no checkout and one secret, for one address, which never reaches a command line', () => {
  const text = workflowText(FILE);
  expect([...new Set(text.match(/secrets\.\w+/g))]).toEqual(['secrets.WHATS_TRUE_HEALTH_SECRET']);
  expect(text).toMatch(/\| curl --config - /);
  expect(text.match(/\$WHATS_TRUE_HEALTH_SECRET\b/g)).toHaveLength(2); // Checked it is set, and written to the config.
  expect(text).not.toMatch(/actions\/checkout/);
  expect(text).toContain(`${HEALTH}\n        ${CHANGES}\n        ${TRUE_DEEP}\n`);
  // Only what it uses: issues to write, and runs to read.
  expect(text).toMatch(/^permissions:\n {2}issues: write.*\n {2}actions: read.*\n/m);
  expect([...text.matchAll(/https?:\/\/[^\s'"$)]+/g)].map((m) => m[0]).filter((u) => !u.includes('github'))).toEqual([
    HEALTH,
    CHANGES,
    TRUE_DEEP,
    TRUE_DEEP, // The list of addresses, then the one that is sent the secret.
  ]);
});

test('check: both answering is nothing down, and nothing is asked twice', () => {
  const result = probe();
  expect(result.status).toBe(0);
  expect(result.output).toBe('down=');
  expect(readFileSync(join(state, 'curl'), 'utf8').trim().split('\n')).toEqual([HEALTH, CHANGES]);
});

test('check: an address that does not answer is asked again, then named', () => {
  const result = probe([CHANGES]);
  expect(result.output).toBe(`down=${CHANGES}`);
  expect(readFileSync(join(state, 'curl'), 'utf8').trim().split('\n')).toEqual([HEALTH, CHANGES, CHANGES]);
  expect(probe([HEALTH, CHANGES]).output).toBe(`down=${HEALTH},${CHANGES}`);
});

test('report: all well and nothing open does nothing', () => {
  expect(report([]).status).toBe(0);
  expect(changes()).toEqual([]);
});

test('report: the first failure does not open an issue', () => {
  put('previous', 'success');
  expect(report([HEALTH]).status).toBe(0);
  put('previous', '');
  expect(report([HEALTH]).status).toBe(0);
  put('previous', 'cancelled');
  expect(report([HEALTH]).status).toBe(0);
  expect(changes()).toEqual([]);
});

test('report: a second failure in a row opens one issue labelled outage', () => {
  put('previous', 'failure');
  const result = report([HEALTH, CHANGES]);
  expect(result.status).toBe(0);
  const [create, ...others] = changes();
  expect(others).toEqual([]);
  expect(flag(create, '--label')).toBe('outage');
  expect(flag(create, '--title')).toMatch(/^Outage from \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  const body = flag(create, '--body');
  expect(body).toContain(`- ${HEALTH}\n- ${CHANGES}`);
  expect(body).toContain(RUN_URL);
  expect(body).toContain(`<!-- down: ${CHANGES},${HEALTH} -->`);
});

test('report: while the issue is open, the same outage adds nothing and a different one adds a comment', () => {
  put('previous', 'failure');
  put('open', '7');
  put('body', `Not answering for two checks in a row:\n\n- ${HEALTH}\n\n<!-- down: ${HEALTH} -->`);
  report([HEALTH]);
  expect(changes()).toEqual([]);
  // Another address goes down too.
  report([HEALTH, CHANGES]);
  const [comment, ...others] = changes();
  expect(others).toEqual([]);
  expect(comment.slice(0, 3)).toEqual(['issue', 'comment', '7']);
  expect(flag(comment, '--body')).toContain(`<!-- down: ${CHANGES},${HEALTH} -->`);
  // The newest comment is the one that counts, not the issue's first message.
  put('gh', '');
  put('comments', JSON.stringify([{ body: `x\n<!-- down: ${CHANGES},${HEALTH} -->` }]));
  report([HEALTH, CHANGES]);
  expect(changes()).toEqual([]);
  report([HEALTH]);
  expect(changes()).toHaveLength(1);
});

test('report: when everything answers again the open issue gets a comment and is closed', () => {
  put('open', '7');
  expect(report([]).status).toBe(0);
  const [comment, close, ...others] = changes();
  expect(others).toEqual([]);
  expect(comment.slice(0, 3)).toEqual(['issue', 'comment', '7']);
  expect(flag(comment, '--body')).toContain('answering again');
  expect(close.slice(0, 3)).toEqual(['issue', 'close', '7']);
});

test('the run fails when anything is down, so the next run can see it', () => {
  const step = 'Fail this run if anything is down';
  expect(workflowText(FILE)).toMatch(
    /- name: Fail this run if anything is down\n\s+if: steps\.probe\.outputs\.down != ''/,
  );
  expect(run(step, { DOWN: CHANGES }).status).toBe(1);
});
