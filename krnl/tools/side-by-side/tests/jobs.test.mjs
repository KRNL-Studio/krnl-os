// jobs() (jobs/wait.mjs): a job today's backend's server has lost, which only the production cron's sweep would
// run, is run through the backend's own runner instead of stopping the run after 60 seconds (the nightly runs of
// 9, 11 and 14 December). Needs the test Postgres and hub's packages, as the side-by-side job has them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scheduledJobs } from '../jobs/wait.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, '../../../../hub');
const PROVISION = path.resolve(HERE, '../../../../.claude/skills/verify/provision.mts');
const DB = process.env.ATLAS_TEST_DATABASE_URL;

/** A server on loopback that answers each path in `answers` with its JSON, and anything else with a 404. */
async function serve(answers) {
  const server = http.createServer((req, res) => {
    const answer = answers[new URL(req.url, 'http://x').pathname];
    res.writeHead(answer === undefined ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

test("a job today's backend's server lost is run once, by the backend's own runner", { skip: !DB && 'needs ATLAS_TEST_DATABASE_URL' }, async (t) => {
  const schema = `atlas_verify_sbsjobs${crypto.randomBytes(4).toString('hex')}`;
  execFileSync(process.execPath, ['--import', 'tsx', PROVISION, DB, schema], { cwd: HUB });
  t.after(() => execFileSync(process.execPath, ['--import', 'tsx', PROVISION, DB, schema, '--drop'], { cwd: HUB }));
  const postgres = createRequire(path.join(HUB, 'package.json'))('postgres');
  const sql = postgres(DB, { max: 1, onnotice: () => {} });
  t.after(() => sql.end());
  const since = Date.now();
  // Jobs as a server writes them, but with no server's timer for them: one due a second ago, one set for later.
  const job = (id, scheduledTime) =>
    sql.unsafe(`insert into ${schema}.documents (id, tbl, creation_time, doc) values ($1, '_scheduled_functions', $2, $3::text::jsonb)`, [
      id,
      since,
      JSON.stringify({ name: 'deletions:sweep', component: '', args: [{}], scheduledTime, state: { kind: 'pending' } }),
    ]);
  await job('sbs_lost_job', since - 1000);
  await job('sbs_later_job', since + 3_600_000);
  // Today's backend answers, and runs nothing: its runner lost the job. The core has no jobs.
  const ts = await serve({ '/api/health': { ok: true } });
  t.after(() => ts.close());
  const core = await serve({ '/api/test/jobs': { busy: 0 } });
  t.after(() => core.close());

  const waits = scheduledJobs({ since, schema, db: DB, ts: ts.url, postgres });
  t.after(() => waits.end());
  await waits.wait({ url: core.url, token: 'test' });
  const kind = async (id) => (await sql.unsafe(`select doc->'state'->>'kind' as kind from ${schema}.documents where id = $1`, [id]))[0].kind;
  assert.equal(await kind('sbs_lost_job'), 'success');
  assert.equal(await kind('sbs_later_job'), 'pending', 'a job set for later is not run');
  assert.equal(waits.lost(), 1);
  assert.deepEqual(waits.lostNames(), ['deletions:sweep']);
  // Quiet now: a second wait runs nothing more.
  await waits.wait({ url: core.url, token: 'test' });
  assert.equal(waits.lost(), 1);
});

test("a job the backend's own runner does not run either stops the run, naming it", async () => {
  // Without a database: the rows come from a stand-in for the postgres package.
  const rows = [{ id: 'j1', name: 'prosemirror:settle', kind: 'pending' }];
  const postgres = () => Object.assign(async () => rows, { unsafe: async () => rows, end: async () => {} });
  const ts = await serve({ '/api/health': { ok: true } });
  const core = await serve({ '/api/test/jobs': { busy: 0 } });
  let ran = 0;
  const waits = scheduledJobs({ since: 0, schema: 's', db: 'postgres://127.0.0.1/x', ts: ts.url, postgres, settle: async () => void ran++ });
  try {
    await assert.rejects(waits.wait({ url: core.url, token: 'test' }), /own runner did not run prosemirror:settle/);
    assert.equal(ran, 1, 'run once, not again and again');
  } finally {
    ts.close();
    core.close();
  }
});

test('a job the server claims while jobs() asks it is left to the server', async () => {
  // The server's runner claims the job as it answers the first round trip, and has finished it two reads later.
  let rows = [{ id: 'j2', name: 'docsNode:seed', kind: 'pending', at: '1' }];
  let reads = 0;
  let claimedAt = Infinity;
  const postgres = () => ({
    unsafe: async () => (++reads >= claimedAt + 2 ? [] : rows),
    end: async () => {},
  });
  const ts = http.createServer((req, res) => {
    rows = [{ ...rows[0], kind: 'inProgress' }];
    claimedAt = reads;
    res.end('{}');
  });
  await new Promise((resolve) => ts.listen(0, '127.0.0.1', resolve));
  const core = await serve({ '/api/test/jobs': { busy: 0 } });
  let ran = 0;
  const waits = scheduledJobs({ since: 0, schema: 's', db: 'postgres://127.0.0.1/x', ts: `http://127.0.0.1:${ts.address().port}`, postgres, settle: async () => void ran++ });
  try {
    await waits.wait({ url: core.url, token: 'test' });
    assert.equal(ran, 0, 'nothing is run here');
    assert.equal(waits.lost(), 0);
  } finally {
    ts.close();
    core.close();
  }
});
