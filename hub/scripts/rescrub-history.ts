// KOB-62. Takes the secrets out of history that was saved before KOB-31, and out of labels, by running
// every stored message, title, label and decision through the rules the server now applies as text arrives
// (public/agent/atlas-redact.mjs). It walks the tables a page at a time with the job `history:rescrub` (convex/history.ts) and writes only
// the rows that change, so it can be stopped and run again at any point and a second run changes nothing.
//
//   ATLAS_DATABASE_URL=... npx tsx scripts/rescrub-history.ts [--dry-run] [--page-size 100] [--state FILE] [--schema atlas]
//
// --dry-run counts what would change and writes nothing. --state FILE keeps where each table has got to, so a
// run that was stopped carries on there; without it a run starts at the beginning, which is only slower.
// It prints counts and the database host. It never prints a message, a title, a label or an id.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';

export const TABLES = ['historySessions', 'historyMessages'] as const;
export type Table = (typeof TABLES)[number];
export type Page = { scanned: number; changed: number; nextCursor: string | null };
export type Totals = Record<Table, { scanned: number; changed: number; pages: number }>;

/** Where each table has got to, and what it has counted so far. `cursor` is the job's own and means nothing here. */
type Progress = {
  dryRun: boolean;
  tables: Partial<Record<Table, { cursor: string | null; done: boolean } & Totals[Table]>>;
};

const readProgress = (file: string | undefined, dryRun: boolean): Progress => {
  const fresh: Progress = { dryRun, tables: {} };
  if (!file || !fs.existsSync(file)) return fresh;
  const held = JSON.parse(fs.readFileSync(file, 'utf8')) as Progress;
  if (held.dryRun !== dryRun)
    throw new Error(`${file} was kept by a ${held.dryRun ? 'dry' : 'real'} run; use another file for this one`);
  return held;
};

/**
 * Walks every table to its end and returns what it saw. `page` runs one page of the job; the command below
 * wires it to the database, and the tests to a test database.
 */
export async function rescrubHistory({
  page,
  pageSize = 100,
  dryRun = false,
  state,
  log = console.log,
}: {
  page: (args: { table: Table; cursor: string | null; limit: number; dryRun: boolean }) => Promise<Page>;
  pageSize?: number;
  dryRun?: boolean;
  state?: string;
  log?: (line: string) => void;
}): Promise<Totals> {
  const progress = readProgress(state, dryRun);
  const totals = {} as Totals;
  for (const table of TABLES) {
    const held = progress.tables[table] ?? { cursor: null, done: false, scanned: 0, changed: 0, pages: 0 };
    progress.tables[table] = held;
    while (!held.done) {
      const result = await page({ table, cursor: held.cursor, limit: pageSize, dryRun });
      held.scanned += result.scanned;
      held.changed += result.changed;
      held.pages++;
      held.cursor = result.nextCursor;
      held.done = result.nextCursor === null;
      // Kept after every page. A stop between a page and this write repeats the page, which changes nothing.
      if (state) fs.writeFileSync(state, JSON.stringify(progress), { mode: 0o600 });
      log(
        `${table} page ${held.pages}: scanned ${result.scanned}, ${dryRun ? 'would change' : 'changed'} ${result.changed}`,
      );
    }
    totals[table] = { scanned: held.scanned, changed: held.changed, pages: held.pages };
  }
  const all = Object.values(totals);
  log(
    `${dryRun ? 'Dry run: nothing was written. ' : ''}Total: scanned ${all.reduce((n, t) => n + t.scanned, 0)}, ${dryRun ? 'would change' : 'changed'} ${all.reduce((n, t) => n + t.changed, 0)}`,
  );
  for (const table of TABLES)
    log(
      `  ${table}: scanned ${totals[table].scanned}, ${dryRun ? 'would change' : 'changed'} ${totals[table].changed}, ${totals[table].pages} pages`,
    );
  return totals;
}

async function main(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'dry-run': { type: 'boolean' },
      'page-size': { type: 'string' },
      'state': { type: 'string' },
      'schema': { type: 'string' },
    },
  });
  const url = process.env.ATLAS_DATABASE_URL;
  if (!url) throw new Error('Set ATLAS_DATABASE_URL');
  const asked = Number(values['page-size'] ?? 100);
  if (!Number.isInteger(asked) || asked < 1) throw new Error('--page-size is a whole number above 0');
  const schema = values.schema ?? process.env.ATLAS_SCHEMA ?? 'atlas';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid schema name');
  const dryRun = values['dry-run'] ?? false;

  const { configure, newRoot, runMutation } = await import('../server/engine/runtime');
  const { moduleLoaders } = await import('../server/modules');
  const { RESCRUB_ROWS } = await import('../convex/history');
  const pageSize = Math.min(asked, RESCRUB_ROWS);
  const sql = postgres(url, { prepare: false, max: 2, idle_timeout: 20, connect_timeout: 10, onnotice: () => {} });
  // Nothing is announced to Realtime: the secrets are only ever taken out, and a History page open now shows the cleaned text when it next loads.
  configure({ sql, modules: moduleLoaders(), topicSecret: randomUUID(), schema, notify: async () => {} });
  try {
    console.log(
      `${dryRun ? 'Dry run on' : 'Cleaning'} ${new URL(url).host}, schema ${schema}, ${pageSize} rows a page`,
    );
    await rescrubHistory({
      pageSize,
      dryRun,
      state: values.state,
      page: async (args) =>
        runMutation(newRoot(null), { component: '', udfPath: 'history:rescrub' }, args) as Promise<Page>,
    });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // The message of an error only: a failed query can carry the text it was holding in its other fields.
    console.error(
      `Stopped: ${error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'unknown error'}. Run it again (with the same --state file, if you gave one) to carry on.`,
    );
    process.exit(1);
  });
}
