/* jobs() for run.mjs: wait until neither side has a scheduled job that is running (`inProgress`) or due and not
   yet started (`pending`, its time come), as both mark them (hub/server/engine/runtime.ts:1290 runJob, krnl-api
   scheduler.rs run_due). Today's backend's are read from its database, leaving out jobs made before `since`
   (the run's start), so one an earlier server stopped mid-run cannot hold this run up. The core's come from
   krnl-api side_by_side.rs. A side still busy after JOBS_TIMEOUT_MS stops the run, naming what it was waiting for.

   Today's backend runs a job from a timer its server sets when the job is made. Only the production cron's
   sweep runs a job whose timer was lost, and the verify instance has no cron. So a lost job stayed due for ever
   and stopped the run: the nightly runs of 9, 11 and 14 December, each on prosemirror:settle. Why the server
   lost it is not known.

   Now a due job is run through the backend's own runner (`settle`, jobs/settle.mts), as the sweep would run it,
   once the server makes no progress on it. That is: round trips to the server (its /api/health, which answers
   only after its event loop has turned and its due timers have fired) go on while each one sees some of the due
   jobs claimed, and the jobs still pending after one that saw none claimed, and at least two in all, are run.
   The runner's claim takes only a pending job, so a job the server claims meanwhile is left to it, and none
   runs twice. This happens only on the verify skill's own instance, whose settings it can give the runner. The
   run reports each job run this way: the server lost it, or was too slow to claim it. */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { serverEnvironment } from '../../../../.claude/skills/verify/environment.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HUB = path.resolve(HERE, '../../../../hub');

/** How often jobs() looks at each side's jobs, and how long it waits for them at most. */
export const JOBS_POLL_MS = 25;
export const JOBS_TIMEOUT_MS = 60_000;

/** The verify skill's schemas: `atlas_verify_<key>`, whose server's settings come from that key. */
export const VERIFY_SCHEMA = /^atlas_verify_([a-z0-9]+)$/;

/** Runs today's backend's jobs `ids` through its own runner, in a process of its own (jobs/settle.mts), with
 *  exactly the environment the verify skill gives its server (.claude/skills/verify/atlas-verify.mjs up), never
 *  this process's own. */
export async function settleTs({ db, schema, ts }, ids) {
  const key = VERIFY_SCHEMA.exec(schema)?.[1];
  if (!key) throw new Error(`jobs(): ${schema} is not a verify skill schema, so its server's settings are not known`);
  const env = serverEnvironment(process.env, { database: db, schema, user: `verify|${key}`, port: new URL(ts).port, key });
  await promisify(execFile)(process.execPath, ['--import', 'tsx', path.join(HERE, 'settle.mts'), ts, ...ids], {
    cwd: HUB,
    env,
    encoding: 'utf8',
    // A runner that hangs (on the database, say) stops here, not at the job's own limit in CI.
    timeout: JOBS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
}

/** The waits: `postgres` is hub's postgres package, `ts` today's backend's address, and `settle` runs jobs its
 *  server made no progress on (settleTs on a verify skill schema, unless a test gives another; none otherwise). */
export function scheduledJobs({ since, schema, db, ts, postgres, settle = VERIFY_SCHEMA.test(schema) ? (ids) => settleTs({ db, schema, ts }, ids) : null }) {
  const sql = postgres(db, { max: 1, onnotice: () => {} });
  const busy = `select id, doc->>'name' as name, doc->'state'->>'kind' as kind, doc->>'scheduledTime' as at from ${schema}.documents
    where tbl = '_scheduled_functions' and creation_time >= $1
      and (doc->'state'->>'kind' = 'inProgress' or (doc->'state'->>'kind' = 'pending' and (doc->>'scheduledTime')::float8 <= $2))`;
  const tsRows = async () => sql.unsafe(busy, [since, Date.now()]);
  // A job and the time it is due: a deletion job its runner retries is pending again, for a later time.
  const pendingIn = (rows) => new Set(rows.filter((r) => r.kind === 'pending').map((r) => `${r.id}@${r.at}`));
  const roundTrip = async () => {
    const res = await fetch(new URL('/api/health', ts));
    await res.arrayBuffer();
  };
  // The jobs run here: one still pending, for the same time, after its runner here has run it was not run at all.
  const settled = new Set();
  let lost = 0;
  const lostNames = [];
  const tsBusy = async () => {
    let rows = await tsRows();
    let left = pendingIn(rows);
    for (let trips = 0; settle && left.size; ) {
      await roundTrip();
      trips++;
      const still = pendingIn(await tsRows());
      const now = new Set([...left].filter((job) => still.has(job)));
      if (now.size === left.size && trips >= 2) break;
      left = now;
    }
    if (settle && left.size) {
      const again = rows.filter((r) => settled.has(`${r.id}@${r.at}`) && left.has(`${r.id}@${r.at}`)).map((r) => r.name);
      if (again.length) throw new Error(`jobs(): today's backend's own runner did not run ${again.join(', ')}`);
      for (const job of left) settled.add(job);
      await settle([...new Set([...left].map((job) => job.slice(0, job.lastIndexOf('@'))))]);
      lost += left.size;
      lostNames.push(...rows.filter((r) => left.has(`${r.id}@${r.at}`)).map((r) => r.name));
      rows = await tsRows();
    }
    return rows.map((r) => `${r.name} (${r.kind})`);
  };
  const rustBusy = async (core) => {
    const res = await fetch(`${core.url}/api/test/jobs`, { headers: { authorization: `Bearer ${core.token}` } });
    if (!res.ok) throw new Error(`jobs(): the core answered ${res.status} when asked for its jobs`);
    const n = (await res.json()).busy;
    if (typeof n !== 'number') throw new Error(`jobs(): the core gave no count of its jobs: ${JSON.stringify(n)}`);
    return n ? [`${n} job${n === 1 ? '' : 's'}`] : [];
  };
  const quiet = async (side, look) => {
    const started = Date.now();
    for (;;) {
      const busyNow = await look();
      if (!busyNow.length) return Date.now() - started;
      if (Date.now() - started > JOBS_TIMEOUT_MS) throw new Error(`jobs(): ${side} still has ${busyNow.join(', ')} due or running after ${JOBS_TIMEOUT_MS / 1000}s`);
      await new Promise((r) => setTimeout(r, JOBS_POLL_MS));
    }
  };
  return {
    /** Resolves with how long each side took to be quiet: [today's backend, the core]. */
    wait: (core) => Promise.all([quiet("today's backend", tsBusy), quiet('the core', () => rustBusy(core))]),
    /** Whether the core can say what jobs it has (a krnl-serve built with test-identities). */
    coreAnswers: async (core) => {
      const res = await fetch(`${core.url}/api/test/jobs`, { headers: { authorization: `Bearer ${core.token}` } });
      return res.ok && typeof (await res.json().catch(() => null))?.busy === 'number';
    },
    /** How many of today's backend's jobs jobs() handed to its runner, as its server made no progress on them. The
     *  runner leaves alone a job the server claimed meanwhile, so this can be more than it ran. */
    lost: () => lost,
    /** Their names, one for each job handed over. */
    lostNames: () => [...lostNames],
    end: () => sql.end(),
  };
}
