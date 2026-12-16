// The gate's check of live-update notices (gate/notices.mjs): a table today's backend names that the core
// does not fails the job unless notices.json lists that call and table, and the list only shrinks.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkNotices, leftOut, readNotices } from '../gate/notices.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE = path.join(HERE, '../gate/gate.mjs');

test('only the tables today\'s backend names and the core does not are left out', () => {
  assert.deepEqual(leftOut(undefined), []);
  assert.deepEqual(leftOut({ ts: 'reads a,b; writes c', rust: 'reads a,b,deviceSignIns; writes c,d' }), []);
  assert.deepEqual(leftOut({ ts: 'reads a,b; writes c,e', rust: 'reads a; writes ' }), ['reads:b', 'writes:c', 'writes:e']);
  // The editor's copy of a page is docUpdates in the core.
  const page = { ts: 'reads ; writes docs,prosemirrorSync/deltas,prosemirrorSync/snapshots', rust: 'reads ; writes docUpdates,docs' };
  assert.deepEqual(leftOut(page), []);
  assert.deepEqual(leftOut({ ...page, rust: 'reads ; writes docs' }), ['writes:docUpdates']);
  assert.throws(() => leftOut({ ts: 'nonsense', rust: 'reads ; writes ' }), /not a list of tables/);
});

test('notices.json lists each call once, with its tables and a reason', () => {
  const ok = readNotices({ notices: { same: { why: 'no-op', calls: ['a a:x #1: writes:t, reads:u'] } } });
  assert.deepEqual(ok.get('a a:x #1'), { reason: 'same', tables: ['reads:u', 'writes:t'] });
  for (const bad of [
    {},
    { notices: [] },
    { notices: { same: { why: '', calls: ['a a:x #1: writes:t'] } } },
    { notices: { same: { why: 'x', calls: [] } } },
    { notices: { same: { why: 'x', calls: ['a a:x #1'] } } },
    { notices: { same: { why: 'x', calls: ['a a:x #0: writes:t'] } } },
    { notices: { same: { why: 'x', calls: ['a a:x #1: deletes:t'] } } },
    { notices: { same: { why: 'x', calls: ['a a:x #1: writes:t', 'a a:x #1: writes:u'] } } },
  ])
    assert.throws(() => readNotices(bad), undefined, JSON.stringify(bad));
  // The list in the repository reads.
  assert.ok(readNotices(JSON.parse(fs.readFileSync(path.join(HERE, '../gate/notices.json'), 'utf8'))).size > 0);
});

test('a table left out fails unless listed, and a listed call that changed or went fails too', () => {
  const made = new Map([
    ['s f:a #1', { tables: { ts: 'reads ; writes t', rust: 'reads ; writes ' } }],
    ['s f:b #1', { tables: { ts: 'reads m; writes ', rust: 'reads ; writes ' } }],
    ['s f:c #1', { same: true }],
  ]);
  const listed = readNotices({ notices: { same: { why: 'no-op', calls: ['s f:a #1: writes:t'] } } });
  let got = checkNotices(made, listed);
  assert.deepEqual(got.unlisted.map((n) => [n.name, n.tables]), [['s f:b #1', ['reads:m']]]);
  assert.deepEqual([got.stale, got.notMade], [[], []]);

  const all = readNotices({ notices: { same: { why: 'no-op', calls: ['s f:a #1: writes:t', 's f:b #1: reads:m', 's f:c #1: writes:t', 's f:gone #1: writes:t'] } } });
  got = checkNotices(made, all);
  assert.deepEqual(got.unlisted, []);
  assert.deepEqual(got.stale.map((n) => n.name), ['s f:c #1']);
  assert.deepEqual(got.notMade.map((n) => n.name), ['s f:gone #1']);

  // Listed for one table, leaving out another as well: the other fails.
  const more = new Map([['s f:a #1', { tables: { ts: 'reads ; writes t,u', rust: 'reads ; writes ' } }]]);
  assert.deepEqual(checkNotices(more, listed).unlisted.map((n) => n.tables), [['writes:u']]);
});

test('gate.mjs fails the job on a notice left out and passes once it is listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbs-gate-'));
  try {
    const write = (name, value) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, JSON.stringify(value));
      return file;
    };
    const report = write('report.json', {
      report: [
        { script: 's', path: 'f:a', same: true, differences: [], tables: { ts: 'reads ; writes t', rust: 'reads ; writes ' } },
        { script: 's', path: 'f:b', same: true, differences: [] },
      ],
    });
    const known = write('known.json', { known: {} });
    const run = (notices, ...more) => {
      try {
        return { code: 0, out: execFileSync('node', [GATE, report, '--known', known, '--notices', notices, ...more], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '' } }) };
      } catch (e) {
        return { code: e.status, out: `${e.stdout}` };
      }
    };
    const none = run(write('none.json', { notices: { other: { why: 'x', calls: ['s f:b #1: writes:t'] } } }));
    assert.equal(none.code, 1);
    assert.match(none.out, /NOTICE {3}s f:a #1 {2}the core leaves out writes:t/);
    assert.match(none.out, /s f:b #1 {2}listed for writes:t/);
    const listedFile = write('listed.json', { notices: { same: { why: 'no-op', calls: ['s f:a #1: writes:t'] } } });
    const listed = { ...run(listedFile), file: listedFile };
    assert.equal(listed.code, 0, listed.out);
    assert.equal(run(path.join(dir, 'missing.json')).code, 2);
    // Listing it is named as a change that grows the list, against the list before; it does not fail the job.
    const entry = { notices: { same: { why: 'no-op', calls: ['s f:a #1: writes:t'] } } };
    const grown = run(listed.file, '--notices-before', write('before.json', { notices: {} }));
    assert.equal(grown.code, 0, grown.out);
    assert.match(grown.out, /ADDED {4}s f:a #1: writes:t \(same\): added to notices.json by this change/);
    assert.doesNotMatch(run(listed.file, '--notices-before', write('before2.json', entry)).out, /ADDED/);
    // A report whose tables are not a list of tables cannot be read: exit 2, not a verdict.
    const bad = write('bad.json', { report: [{ script: 's', path: 'f:a', same: true, differences: [], tables: { ts: 'nonsense', rust: 'reads ; writes ' } }] });
    try {
      execFileSync('node', [GATE, bad, '--known', known, '--notices', listed.file], { encoding: 'utf8', stdio: 'pipe' });
      assert.fail('a report it cannot read passed');
    } catch (e) {
      assert.equal(e.status, 2, `${e.stdout}${e.stderr}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
