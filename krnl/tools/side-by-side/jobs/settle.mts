/* Runs the scheduled jobs named, of today's backend, through that backend's own job runner
   (hub/server/engine/runtime.ts runJob) in this process. For jobs() in run.mjs (jobs/wait.mjs), which starts it
   with the environment the verify skill gives its server, and only for that server's schema.

   A job the server's runner has lost is run here, as the production cron's sweep would run it. The runner claims
   a job with one update that takes only a pending job that is due. So a job the server claims first is left to
   it, and no job runs twice.

     node --import tsx <this file> <today's backend's address> <job id>...

   Run from hub/, so tsx and the backend's packages resolve. */
const [origin, ...ids] = process.argv.slice(2);
if (!origin || !ids.length) throw new Error('usage: settle.mts <address> <job id>...');
if (!/^atlas_verify_[a-z0-9]+$/.test(process.env.ATLAS_SCHEMA ?? '') || !process.env.ATLAS_DATABASE_URL)
  throw new Error("settle.mts runs only with the verify skill's server environment (jobs/wait.mjs gives it)");

const { handle } = await import('../../../../hub/server/handler.ts');
const { runJob, settleJobs } = await import('../../../../hub/server/engine/runtime.ts');
// The handler configures the engine on the schema with the first request it takes.
await handle(new Request(new URL('/api/health', origin)));
const ran = await Promise.allSettled(ids.map((id) => runJob(id)));
await settleJobs();
const failed = ran.flatMap((r, i) => (r.status === 'rejected' ? [`${ids[i]}: ${String(r.reason?.message ?? r.reason)}`] : []));
if (failed.length) {
  console.error(`today's backend's runner failed:\n${failed.join('\n')}`);
  process.exit(1);
}
process.exit(0);
