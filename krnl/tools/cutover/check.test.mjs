// The cutover's checks (check.mjs) on made-up exports and reports: each passes what is whole and fails what is not.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { checkHealth, checkKit, compareCounts, compareHosted, compareInbox, footerSummary, INBOX_REPORT, parseImportReport, readExport, sample, spotCheck } from './check.mjs';

// As krnl-import prints it (krnl-import/src/lib.rs, impl Display for Report).
const REPORT = `moved in workspace "Studio" (ws123) as owner@example.com (u1)
table                        in the file in the store kept aside
apiKeys                                2            0          2
issues                                 3            3          0
users                                  1            1          0
files: 1 (10 bytes), each matching its size and SHA-256, kept aside
every row accounted for: 6 rows
`;
const footer = { rows: { apiKeys: 2, issues: 3, users: 1 }, files: 1, bytes: 10, notReached: {}, missingFiles: [], census: [] };

test('the import report reads as numbers, and a cut one is refused', () => {
  const r = parseImportReport(REPORT);
  assert.deepEqual(r.workspace, { name: 'Studio', id: 'ws123', email: 'owner@example.com', as: 'u1' });
  assert.deepEqual(r.tables.apiKeys, { inFile: 2, inStore: 0, kept: 2 });
  assert.equal(r.accounted, 6);
  assert.throws(() => parseImportReport(REPORT.split('\n').slice(0, 4).join('\n')), /not a whole krnl-import report/);
});

test('counts hold when every exported row is moved in or kept aside, and fail on any row lost', () => {
  assert.deepEqual(compareCounts(footer, parseImportReport(REPORT)).problems, []);
  const short = parseImportReport(REPORT.replace('issues                                 3            3', 'issues                                 3            2'));
  assert.match(compareCounts(footer, short).problems.join('\n'), /issues: 3 rows read, 2 moved in and 0 kept aside/);
  const more = { ...footer, rows: { ...footer.rows, issues: 4 } };
  const problems = compareCounts(more, parseImportReport(REPORT)).problems.join('\n');
  assert.match(problems, /issues: 4 rows exported, the import read 3/);
  assert.match(problems, /accounted for 6 rows, the export's footer counts 7/);
  const extra = { ...footer, rows: { ...footer.rows, boards: 1 } };
  assert.match(compareCounts(extra, parseImportReport(REPORT)).problems.join('\n'), /boards: 1 rows exported, and the import report does not name the table/);
});

test('the inbox is accounted for notice by notice', () => {
  const archive = { notices: [{}, {}, {}] };
  const ok = { exported: 3, imported: 1, alreadyPresent: 0, missingRecipient: 1, missingActor: 0, missingTarget: 1 };
  assert.deepEqual(compareInbox(archive, ok).problems, []);
  // The names krnl-serve prints: its Report's fields, camelCased by serde.
  const source = fs.readFileSync(new URL('../../crates/krnl-api/src/inbox_history.rs', import.meta.url), 'utf8');
  assert.match(source, /#\[serde\(rename_all = "camelCase"\)\]\s*pub struct Report \{/);
  const fields = /pub struct Report \{([^}]*)\}/.exec(source)[1].match(/\w+(?=:)/g).map((f) => f.replace(/_(\w)/g, (_, c) => c.toUpperCase()));
  assert.deepEqual(fields, INBOX_REPORT);
  assert.match(compareInbox(archive, { exported: 3, imported: 1, already_present: 0 }).problems.join('\n'), /no alreadyPresent, missingRecipient/);
  assert.equal(compareInbox(archive, { ...ok, imported: 0 }).problems.length, 1);
  assert.equal(compareInbox({ notices: [{}] }, ok).problems.length, 1);
});

test('an export with no footer was cut short and is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-check-'));
  try {
    const header = { kind: 'header', format: 'krnl-os-workspace', workspace: { id: 'ws123', name: 'Studio' }, exportedAt: 'now' };
    const write = (lines) => {
      const file = path.join(dir, 'x.jsonl.gz');
      fs.writeFileSync(file, gzipSync(lines.map((l) => JSON.stringify(l)).join('\n') + '\n'));
      return file;
    };
    assert.throws(() => readExport(write([header, { kind: 'row' }])), /no footer: the export was cut short/);
    assert.throws(() => readExport(write([{ kind: 'row' }, { kind: 'footer' }])), /not a workspace export/);
    const whole = readExport(write([header, { kind: 'footer', ...footer, census: [{ table: 'mcpTokens', inDatabase: 4, exported: 0, why: 'secret' }] }]));
    const said = footerSummary(whole).lines.join('\n');
    assert.match(said, /mcpTokens\s+4 {2}secret/);
    assert.doesNotMatch(said, /no link reached/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the kit verifies only against the key atlas-kit.mjs pins', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').publicKey;
  const pins = (key) => `export const KIT_PUBLIC_KEY = '${key.export({ type: 'spki', format: 'der' }).toString('base64')}';`;
  const json = Buffer.from(JSON.stringify({ version: 'abcdefabcdef', files: { 'a.sh': '0'.repeat(64) }, signedAt: '2026-12-16T00:00:00Z' }));
  const sig = Buffer.from(`${sign(null, json, privateKey).toString('base64')}\n`);
  assert.deepEqual(checkKit(json, sig, pins(publicKey)).problems, []);
  assert.match(checkKit(json, sig, pins(other)).problems.join(), /not signed with the key atlas-kit.mjs pins/);
  assert.match(checkKit(Buffer.from('{}'), sig, pins(publicKey)).problems.join(), /not signed/);
  assert.match(checkKit(json, sig, 'no key').problems.join(), /pins no KIT_PUBLIC_KEY/);
});

test('a served kit file must match the signed manifest', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pins = `export const KIT_PUBLIC_KEY = '${publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}';`;
  const body = Buffer.from('echo hello\n');
  const json = Buffer.from(JSON.stringify({ version: 'abcdefabcdef', files: { 'a.sh': createHash('sha256').update(body).digest('hex'), 'b.sh': '0'.repeat(64) }, signedAt: '2026-12-16T00:00:00Z' }));
  const sig = sign(null, json, privateKey).toString('base64');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-'));
  fs.writeFileSync(path.join(dir, 'a.sh'), body);
  assert.deepEqual(checkKit(json, sig, pins, dir).problems, ['b.sh: not served']);
  fs.writeFileSync(path.join(dir, 'b.sh'), 'changed');
  assert.deepEqual(checkKit(json, sig, pins, dir).problems, ['b.sh: served bytes do not match kit.json']);
  fs.rmSync(dir, { recursive: true });
});

test('health says frozen or not, and anything else fails', () => {
  const frozen = JSON.stringify({ ok: true, database: 'ok', frozen: true, commit: 'abc' });
  const open = JSON.stringify({ ok: true, database: 'ok', commit: 'abc' });
  assert.deepEqual(checkHealth(frozen, true).problems, []);
  assert.deepEqual(checkHealth(open, false).problems, []);
  assert.match(checkHealth(open, true).problems.join(), /NOT frozen/);
  assert.match(checkHealth(frozen, false).problems.join(), /still frozen/);
  assert.match(checkHealth('<html>', true).problems.join(), /did not answer JSON/);
  assert.match(checkHealth(JSON.stringify({ ok: false, frozen: true }), true).problems.join(), /not ok/);
  // The core's own health (krnl-api/src/lib.rs `health`) never passes for the legacy app, frozen or not.
  const core = JSON.stringify({ ok: true, ready: true, database: 'ok', commit: 'abc', mode: 'workos', readOnly: false });
  assert.match(checkHealth(core, false).problems.join(), /core answering, not the legacy app/);
  assert.match(checkHealth(core, true).problems.join(), /core answering, not the legacy app/);
});

test('a sample spreads over the list', () => {
  const xs = Array.from({ length: 100 }, (_, i) => i);
  assert.deepEqual(sample(xs.slice(0, 3), 25), [0, 1, 2]);
  const s = sample(xs, 10);
  assert.equal(s.length, 10);
  assert.equal(s[0], 0);
  assert.ok(s.at(-1) >= 90);
});

test('the spot check opens by id what the issue list leaves out, and fails only what is not there', async () => {
  const row = (table, id, doc) => ({ kind: 'row', table, id, doc });
  const exported = {
    header: { workspace: { id: 'ws1', name: 'Studio' } },
    lines: [
      row('users', 'u1', { email: 'owner@example.com' }),
      row('members', 'm1', { userId: 'u1' }),
      row('projects', 'p1', { key: 'KS' }),
      row('issues', 'i1', { projectId: 'p1', number: 1, title: 'Listed' }),
      row('issues', 'i2', { projectId: 'p1', number: 2, title: 'Waits under triage' }),
      row('issues', 'i3', { projectId: 'p1', number: 3, title: 'Lost' }),
    ],
  };
  const asked = [];
  const answers = {
    'workspaces:mine': () => [{ _id: 'ws1', name: 'Studio' }],
    'members:list': () => [{ email: 'owner@example.com' }],
    'issues:list': () => ({ issues: [{ _id: 'i1', title: 'Listed' }] }),
    'issues:get': ({ issueId }) => ({ i1: { _id: 'i1', title: 'Listed' }, i2: { _id: 'i2', title: 'Waits under triage' } })[issueId] ?? null,
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const [call] = JSON.parse(body).calls;
      asked.push(call);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ results: [{ status: 'success', value: answers[call.path](call.args) }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { problems, lines } = await spotCheck(exported, `http://127.0.0.1:${server.address().port}`, 'token');
    // The sample opens each issue too, so the lost one is named twice.
    assert.deepEqual(problems, ['project KS: 3 issues, 1 listed, 1 more opened by id, 1 not there', 'KS-3 is "Lost"']);
    assert.ok(lines.some((l) => l.startsWith('ok      members: 1 of 1')));
    const list = asked.find((c) => c.path === 'issues:list').args;
    assert.deepEqual(list.filter.statuses, ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled']);
    assert.equal(list.closedLimit, 5000);
  } finally {
    server.close();
  }
});

test('a hosted move must carry every eligible key and form, and a publication for each link', () => {
  const exported = {
    header: { hostedMove: true },
    lines: [
      { kind: 'row', table: 'apiKeys' },
      { kind: 'row', table: 'apiKeys' },
      { kind: 'row', table: 'databaseForms', doc: {} },
      { kind: 'row', table: 'databaseForms', doc: { tokenHash: 'never printed' } },
    ],
  };
  const report = parseImportReport(`form links carried: 1\n${REPORT}`);
  const check = () => compareHosted(exported, report);
  assert.equal(check().problems.length, 2);
  report.tables.apiKeys = { inFile: 2, inStore: 2, kept: 0 };
  report.tables.databaseForms = { inFile: 2, inStore: 2, kept: 0 };
  assert.deepEqual(check().problems, []);
  exported.lines[0].withheld = true;
  assert.equal(check().problems.length, 1);
  report.tables.apiKeys = { inFile: 2, inStore: 1, kept: 1 };
  assert.deepEqual(check().problems, []);
  report.formLinks = 0;
  assert.deepEqual(check().problems, ['form links: 1 exported, 0 carried']);
  assert.doesNotMatch(JSON.stringify(check()), /never printed/);
  report.formLinks = null;
  assert.equal(check().problems.length, 1);
});
