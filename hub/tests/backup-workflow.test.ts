// .github/workflows/backup.yml: the nightly dump to R2, the 30-day clean-up, and the monthly restore
// check. The steps' own shell scripts run here against stand-ins for `docker`, `aws` and `gh` that note what
// they were asked, so nothing reaches Postgres, R2 or GitHub. (The real pg_dump and pg_restore commands were
// run against a real Postgres when this was written; see the pull request.)
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { GH_STAND_IN, stepScript, workflowPath, workflowText } from './workflowSteps';

const FILE = 'backup.yml';
const RUN_URL = 'https://github.com/krnl/atlas/actions/runs/7';
const day = (daysAgo: number) => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

let dir: string;
let state: string;
let work: string;
const put = (name: string, value: string) => writeFileSync(join(state, name), value);
const lines = (name: string) => readFileSync(join(state, name), 'utf8').split('\n').filter(Boolean);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'krnl-backup-test-'));
  state = join(dir, 'state');
  work = join(dir, 'work');
  for (const d of [join(dir, 'bin'), state, work]) mkdirSync(d);
  const stand = (name: string, script: string) => {
    writeFileSync(join(dir, 'bin', name), `#!/usr/bin/env bash\n${script}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  stand('gh', GH_STAND_IN);
  // The workflow runs on Ubuntu. Use the equivalent system commands when its scripts run on macOS.
  if (process.platform === 'darwin') {
    stand('stat', `if [ "$1 $2" = '-c %s' ]; then exec /usr/bin/stat -f %z "$3"; fi
exec /usr/bin/stat "$@"`);
    stand('date', `case "$1 $2" in
  '-u -d')
    if [ "$3" = '30 days ago' ]; then exec /bin/date -u -v-30d "$4"; fi
    exec /bin/date -u -j -f '%Y-%m-%d %H:%M:%S' "$3 00:00:00" "$4" ;;
  *) exec /bin/date "$@" ;;
esac`);
  }
  // Notes the call, and answers like the Postgres tools in the image would. Docker passes a container's output
  // on in pieces as they come, so a listing can arrive in two parts (catalogue, then catalogue.later).
  stand(
    'docker',
    `for a in "$@"; do printf '%s' "$a" | jq -Rs .; done | jq -sc . >> "$STATE/docker"
case " $* " in
  *" pg_dump "* | *"pg_dump --dbname"*) head -c "\${DUMP_BYTES:-20000}" /dev/zero | tr '\\0' x ;;
  *"pg_restore --list"*) cat "$STATE/catalogue"; if [ -s "$STATE/catalogue.later" ]; then sleep 0.3; cat "$STATE/catalogue.later"; fi ;;
  *"psql "*) case "$*" in *BACKUP_DATABASE_URL*) cat "$STATE/live_counts" ;; *) cat "$STATE/restored_counts" ;; esac ;;
  *"pg_restore "*) exit "\${RESTORE_STATUS:-0}" ;;
esac`,
  );
  // Notes the call; a listing answers from a file, and a download makes the file.
  stand(
    'aws',
    `for a in "$@"; do printf '%s' "$a" | jq -Rs .; done | jq -sc . >> "$STATE/aws"
case "$1 $2" in
  "s3api list-objects-v2") cat "$STATE/objects.json" ;;
  "s3 cp") case "$3" in s3://*) echo "copy of $3" > "$4" ;; esac ;;
esac`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  for (const name of ['gh', 'docker', 'aws']) put(name, '');
  put('open', '');
  put('previous', '');
  put('body', '');
  put('comments', '[]');
  put('catalogue', '3671; 0 110243 TABLE DATA atlas documents postgres\n');
  put('catalogue.later', '');
  put('live_counts', 'users|120\nworkspaces|4\n');
  put('restored_counts', 'users|120\nworkspaces|4\n');
  put('objects.json', '{}');
  for (const f of ['env', 'output']) writeFileSync(join(work, f), '');
  rmSync(join(work, 'atlas-today.dump'), { force: true });
});

const run = (job: string, step: string, env: Record<string, string> = {}) => {
  const result = spawnSync('bash', ['-e', '-c', stepScript(FILE, step, job)], {
    cwd: work,
    env: {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      STATE: state,
      GITHUB_ENV: join(work, 'env'),
      PG_IMAGE: 'postgres:17-alpine',
      PREFIX: 'backups/atlas',
      RUN_URL,
      R2_BUCKET: 'krnl-backups',
      R2_ACCOUNT_ID: 'acct',
      BACKUP_DATABASE_URL: 'postgres://reader@db/postgres',
      ...env,
    },
    encoding: 'utf8',
  });
  return { status: result.status, out: result.stdout + result.stderr };
};
const objects = (...keys: string[]) => put('objects.json', JSON.stringify({ Contents: keys.map((Key) => ({ Key })) }));
const ghChanges = () =>
  lines('gh')
    .map((line) => JSON.parse(line) as string[])
    .filter(([a, b]) => a === 'issue' && ['create', 'comment', 'close'].includes(b));
const awsCalls = () => lines('aws').map((line) => JSON.parse(line) as string[]);

test('it runs nightly and monthly, and each job runs on its own schedule or by hand', () => {
  const text = workflowText(FILE);
  expect(text).toMatch(/^ {2}schedule:\n {4}- cron: '17 2 \* \* \*'.*\n {4}- cron: '47 3 1 \* \*'.*\n/m);
  expect(text).toContain(
    "github.event.schedule == '17 2 * * *' || (github.event_name == 'workflow_dispatch' && inputs.job == 'backup')",
  );
  expect(text).toContain(
    "github.event.schedule == '47 3 1 * *' || (github.event_name == 'workflow_dispatch' && inputs.job == 'restore-check')",
  );
});

test('it reads only the secrets it documents, and the dump is the schema, with row security asked for', () => {
  const text = workflowText(FILE);
  const used = [...text.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]);
  expect([...new Set(used)].sort()).toEqual([
    'BACKUP_DATABASE_URL',
    'R2_ACCESS_KEY_ID',
    'R2_ACCOUNT_ID',
    'R2_BUCKET',
    'R2_ENDPOINT',
    'R2_SECRET_ACCESS_KEY',
  ]);
  for (const name of used)
    expect(text.split('\n').slice(0, 20).join('\n')).toContain(name === 'R2_ENDPOINT' ? 'R2_ACCOUNT_ID' : name);
  expect(text).toContain(
    'pg_dump --dbname "$BACKUP_DATABASE_URL" --format=custom --schema=atlas --no-owner --no-privileges --enable-row-security',
  );
  expect(text).not.toMatch(/actions\/checkout/);
});

test.each(['backup', 'restore-check'])(
  '%s: says which secrets are missing, and passes when they are all there',
  (job) => {
    const step = 'Check the secrets are set';
    const all = {
      BACKUP_DATABASE_URL: 'x',
      R2_BUCKET: 'b',
      AWS_ACCESS_KEY_ID: 'k',
      AWS_SECRET_ACCESS_KEY: 's',
      R2_ACCOUNT_ID: 'a',
      R2_ENDPOINT: '',
    };
    expect(run(job, step, all).status).toBe(0);
    // The full address works in place of the account.
    expect(run(job, step, { ...all, R2_ACCOUNT_ID: '', R2_ENDPOINT: 'https://x.example' }).status).toBe(0);
    const missing = run(job, step, { ...all, AWS_SECRET_ACCESS_KEY: '', R2_ACCOUNT_ID: '', BACKUP_DATABASE_URL: '' });
    expect(missing.status).toBe(1);
    const wanted =
      job === 'backup'
        ? ' BACKUP_DATABASE_URL R2_SECRET_ACCESS_KEY R2_ACCOUNT_ID'
        : ' R2_SECRET_ACCESS_KEY R2_ACCOUNT_ID';
    expect(missing.out).toContain(`Backups are not set up. Add these as Actions secrets:${wanted}`);
  },
);

test('backup: dumps, checks the dump, counts the rows, and names the file for the next steps', () => {
  const result = run('backup', 'Dump the database');
  expect(result.status).toBe(0);
  const file = `atlas-${day(0)}.dump`;
  expect(readFileSync(join(work, 'env'), 'utf8')).toBe(`FILE=${file}\n`);
  expect(readFileSync(join(work, file)).length).toBe(20000);
  expect(readFileSync(join(work, `${file}.counts`), 'utf8')).toBe('users|120\nworkspaces|4\n');
  // The connection string goes in by name, never on a command line.
  expect(lines('docker').join('\n')).not.toContain('reader@db');
  rmSync(join(work, file));
  rmSync(join(work, `${file}.counts`));
});

test('backup: an empty dump, or one with no documents in it, is a failure and not a backup', () => {
  const small = run('backup', 'Dump the database', { DUMP_BYTES: '300' });
  expect(small.status).toBe(1);
  expect(small.out).toContain('The dump is only 300 bytes.');
  put('catalogue', '3672; 0 110266 TABLE DATA atlas files postgres\n');
  const hollow = run('backup', 'Dump the database');
  expect(hollow.status).toBe(1);
  expect(hollow.out).toContain('The dump has no documents table in it.');
  put('catalogue', '3671; 0 110243 TABLE DATA atlas documents postgres\n');
  put('live_counts', '');
  expect(run('backup', 'Dump the database').out).toContain('Could not count the rows.');
});

// KOB-73: on 26 Oct the listing named the documents table, grep -q stopped reading at that match, and the rest of
// the listing hit a closed pipe. pipefail failed the step, so a good dump was reported as having no documents table.
test('backup: a listing that arrives in parts, with the documents table first, is still a backup', () => {
  const rest = Array.from(
    { length: 2000 },
    (_, i) => `${4000 + i}; 1259 ${200000 + i} INDEX atlas by_field_${i} postgres`,
  );
  put('catalogue.later', [...rest, ''].join('\n'));
  const result = run('backup', 'Dump the database');
  expect(result.out).not.toContain('The dump has no documents table in it.');
  expect(result.status).toBe(0);
  const file = `atlas-${day(0)}.dump`;
  rmSync(join(work, file), { force: true });
  rmSync(join(work, `${file}.counts`), { force: true });
  rmSync(join(work, `${file}.list`), { force: true });
});

test('no workflow pipes into grep -q, which stops reading and fails the writer under pipefail', () => {
  for (const file of readdirSync(dirname(workflowPath(FILE))).filter((f) => /\.ya?ml$/.test(f)))
    expect(workflowText(file), file).not.toMatch(/\|\s*grep\s+(-\w*q|--quiet)/);
});

test('backup: uploads the dump and its counts under the prefix, to the account address or the full one', () => {
  const file = `atlas-${day(0)}.dump`;
  expect(run('backup', 'Upload to R2', { FILE: file }).status).toBe(0);
  expect(awsCalls().map((c) => c.slice(0, 4))).toEqual([
    ['s3', 'cp', file, `s3://krnl-backups/backups/atlas/${file}`],
    ['s3', 'cp', `${file}.counts`, `s3://krnl-backups/backups/atlas/${file}.counts`],
  ]);
  expect(awsCalls()[0]).toContain('https://acct.r2.cloudflarestorage.com');
  put('aws', '');
  run('backup', 'Upload to R2', { FILE: file, R2_ENDPOINT: 'https://eu.example' });
  expect(awsCalls()[0]).toContain('https://eu.example');
});

test('backup: removes our own copies from before the last 30 days, and nothing else', () => {
  const key = (daysAgo: number, tail = '.dump') => `backups/atlas/atlas-${day(daysAgo)}${tail}`;
  objects(
    key(60),
    key(60, '.dump.counts'),
    key(31),
    key(30),
    key(29, '.dump.counts'),
    key(0),
    'backups/atlas/notes.txt',
    'backups/atlas/atlas-2020-01-01.dump.bak',
    'files/atlas-2020-01-01.dump',
  );
  expect(run('backup', 'Remove copies older than 30 days').status).toBe(0);
  const removed = awsCalls()
    .filter(([a, b]) => a === 's3' && b === 'rm')
    .map((c) => c[2]);
  expect(removed).toEqual([key(60), key(60, '.dump.counts'), key(31)].map((k) => `s3://krnl-backups/${k}`));
});

test('restore: restores the newest copy, however many there are, and fetches its counts too', () => {
  objects(
    `backups/atlas/atlas-${day(2)}.dump`,
    `backups/atlas/atlas-${day(1)}.dump`,
    `backups/atlas/atlas-${day(1)}.dump.counts`,
    `backups/atlas/atlas-${day(3)}.dump`,
  );
  const result = run('restore-check', 'Fetch the newest copy');
  expect(result.status).toBe(0);
  const file = `atlas-${day(1)}.dump`;
  expect(readFileSync(join(work, 'env'), 'utf8')).toBe(`FILE=${file}\n`);
  expect(
    awsCalls()
      .filter(([a, b]) => a === 's3' && b === 'cp')
      .map((c) => c[2]),
  ).toEqual([`s3://krnl-backups/backups/atlas/${file}`, `s3://krnl-backups/backups/atlas/${file}.counts`]);
  expect(existsSync(join(work, `${file}.counts`))).toBe(true);
});

test('restore: no copy at all, or only an old one, fails and says so', () => {
  objects();
  expect(run('restore-check', 'Fetch the newest copy').out).toContain(
    'There is no backup in krnl-backups/backups/atlas/ to restore.',
  );
  objects(`backups/atlas/atlas-${day(9)}.dump`);
  const stale = run('restore-check', 'Fetch the newest copy');
  expect(stale.status).toBe(1);
  expect(stale.out).toContain(`The newest backup is atlas-${day(9)}.dump, 9 days old. The nightly backup has stopped.`);
});

test('restore: leaves the policies out and fails if the restore has an error', () => {
  put(
    'catalogue',
    '3671; 0 110243 TABLE DATA atlas documents postgres\n3700; 3256 110400 POLICY atlas documents atlas_readonly_select postgres\n',
  );
  const file = 'atlas-today.dump';
  expect(run('restore-check', 'Restore it', { FILE: file }).status).toBe(0);
  expect(readFileSync(join(work, 'restore.list'), 'utf8')).toBe('3671; 0 110243 TABLE DATA atlas documents postgres\n');
  const restore = lines('docker')
    .map((l) => JSON.parse(l) as string[])
    .find((c) => c.includes('--use-list'))!;
  expect(restore).toContain('--exit-on-error');
  expect(run('restore-check', 'Restore it', { FILE: file, RESTORE_STATUS: '1' }).status).toBe(1);
});

test('restore: row counts must match what was counted after the dump, give or take a few new rows', () => {
  const file = 'atlas-today.dump';
  const check = (counted: string, restored: string) => {
    writeFileSync(join(work, `${file}.counts`), counted);
    put('restored_counts', restored);
    return run('restore-check', 'Check the row counts', { FILE: file });
  };
  expect(check('users|120\nworkspaces|4\n', 'users|120\nworkspaces|4\n').status).toBe(0);
  // A few rows were added after the dump was taken.
  expect(check('users|1000\nworkspaces|4\n', 'users|980\nworkspaces|0\n').status).toBe(0);
  const missing = check('users|1000\nworkspaces|40\n', 'users|900\nworkspaces|40\n');
  expect(missing.status).toBe(1);
  expect(missing.out).toContain('users: 900 rows restored, 1000 counted after the dump.');
  expect(missing.out).toContain('The restored copy is missing rows.');
  // A table that did not come back at all.
  expect(check('users|120\nworkspaces|40\n', 'users|120\n').out).toContain(
    'workspaces: 0 rows restored, 40 counted after the dump.',
  );
  // A copy that came with no counts is not checked by guessing.
  writeFileSync(join(work, `${file}.counts`), '');
  expect(run('restore-check', 'Check the row counts', { FILE: file }).out).toContain(
    'The copy came with no row counts.',
  );
});

test.each(['backup', 'restore-check'])(
  '%s: a failure opens one issue labelled backup, again adds a comment, and a good run closes it',
  (job) => {
    const step = 'Report a failure, or that it is working again';
    run(job, step, { RESULT: 'failure' });
    const [create, ...others] = ghChanges();
    expect(others).toEqual([]);
    expect(create.slice(0, 3)).toEqual(['issue', 'create', '--label']);
    expect(create[3]).toBe('backup');
    expect(create[create.indexOf('--body') + 1]).toContain(RUN_URL);

    put('gh', '');
    put('open', '9');
    run(job, step, { RESULT: 'failure' });
    expect(ghChanges().map((c) => c.slice(0, 3))).toEqual([['issue', 'comment', '9']]);

    put('gh', '');
    run(job, step, { RESULT: 'success' });
    expect(ghChanges().map((c) => c.slice(0, 3))).toEqual([
      ['issue', 'comment', '9'],
      ['issue', 'close', '9'],
    ]);

    put('gh', '');
    put('open', '');
    run(job, step, { RESULT: 'success' });
    expect(ghChanges()).toEqual([]);
  },
);
