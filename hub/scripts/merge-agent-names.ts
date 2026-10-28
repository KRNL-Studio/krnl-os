// KOB-13. Merges the agent names sessions made up into their device agents, as Rohit approved: each name keeps its
// posts, its open issues and named agents move to the device agent, it stops being a member, and a call under it
// speaks as the device agent from then on. It runs the job `members:mergeAgents`, which skips names already merged,
// so a second run changes nothing.
//
//   ATLAS_DATABASE_URL=... npx tsx scripts/merge-agent-names.ts --plan FILE [--dry-run] [--schema atlas]
//
// The plan is JSON: { "workspaceId": "...", "merges": [{ "into": "claude-code@rog", "from": ["...", ...] }] }.
// It prints each name with what moved, and the database host.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';

type Plan = { workspaceId: string; merges: { into: string; from: string[] }[] };
type Row = { name: string; merged: boolean; issues: number; named: number; note?: string };

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: { 'plan': { type: 'string' }, 'dry-run': { type: 'boolean' }, 'schema': { type: 'string' } },
  });
  const url = process.env.ATLAS_DATABASE_URL;
  if (!url) throw new Error('Set ATLAS_DATABASE_URL');
  if (!values.plan) throw new Error('Give --plan FILE');
  const plan = JSON.parse(fs.readFileSync(values.plan, 'utf8')) as Plan;
  const schema = values.schema ?? process.env.ATLAS_SCHEMA ?? 'atlas';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid schema name');
  const dryRun = values['dry-run'] ?? false;

  const { configure, newRoot, runMutation } = await import('../server/engine/runtime');
  const { moduleLoaders } = await import('../server/modules');
  const sql = postgres(url, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 10, onnotice: () => {} });
  // Nothing is announced to Realtime: the Agents page shows the change when it next loads.
  configure({ sql, modules: moduleLoaders(), topicSecret: randomUUID(), schema, notify: async () => {} });
  try {
    console.log(`${dryRun ? 'Dry run on' : 'Merging on'} ${new URL(url).host}, schema ${schema}`);
    for (const { into, from } of plan.merges) {
      const rows = (await runMutation(
        newRoot(null),
        { component: '', udfPath: 'members:mergeAgents' },
        { workspaceId: plan.workspaceId, into, from, dryRun },
      )) as Row[];
      console.log(`into ${into}:`);
      for (const r of rows)
        console.log(
          `  ${r.merged ? 'merged' : dryRun && !r.note ? 'would merge' : 'skipped'}  ${r.name}  (${r.note ?? `${r.issues} open issues, ${r.named} named agents`})`,
        );
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(
      `Stopped: ${error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'unknown error'}. Run it again: names already merged are skipped.`,
    );
    process.exit(1);
  });
}
