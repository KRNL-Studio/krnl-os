/*
 * Taking your data out. The browser asks for an export a page at a time and zips the pages itself
 * (src/export/), so the server holds no job and keeps no ZIP. There are two exports:
 * - a workspace's, for its owners and admins: every table the cascade map (lib/purge.ts) says goes in one,
 *   as raw rows, plus Markdown for pages, issues and channels, and the files attached to them;
 * - a person's own, for anyone: their profile, memberships, History, and what they wrote.
 *
 * Two rules decide everything here. An export never shows more than the app does: every row is read
 * under the exporter's own access (lib/exportRows.ts), the role is checked on every page and not only
 * the first, and a file link is made only for a file the exporter can open. And it never holds a secret:
 * the map names, table by table, the fields that are removed first, and tables that are only secrets are
 * left out (tests/purge-map.test.ts and convex/exports.test.ts check both).
 */
import { v } from 'convex/values';
import { query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Doc, TableNames } from './_generated/dataModel';
import { fail, isAdmin, requireMember, requireUser } from './lib/access';
import { cascade, type ExportRule } from './lib/purge';
import { takeVisible } from './lib/scan';
import {
  decodeCursor,
  encodeCursor,
  exportable,
  hopsFrom,
  pageOf,
  walk,
  type Db,
  type Hop,
  type Row,
} from './lib/exportWalk';
import { exporter, readerOf, stageMessage, without, type X } from './lib/exportRows';
import { exportHistoryPage, isHistoryExport } from './history';
import { readFileFor } from './filesAccess';
import type { ExportFile, ExportPlan } from '../shared/exportFormat';

/** A row bigger than this (in characters of JSON) is not sent: a page must fit in one answer. */
const ROW_MAX = 1_500_000;
/** Files whose links are asked for at once. */
const LINKS_AT_ONCE = 25;

const tableNames = Object.keys(cascade) as TableNames[];
const cursorV = v.union(v.string(), v.null());
type Scope = 'workspace' | 'personal';
type Open = Extract<ExportRule, { never: readonly string[] }>;

/** The tables an export of this kind carries, in the map's order. */
const tablesFor = (scope: Scope) =>
  tableNames.filter((t) => {
    const rule = cascade[t].export;
    return !('skip' in rule) && rule.in.includes(scope);
  });

function planOf(scope: Scope, name: string, by: string): ExportPlan {
  const tables = tablesFor(scope);
  return {
    scope,
    name,
    by,
    tables,
    // A workspace export says what it leaves out, and why; a person's own is what it says it is.
    skipped:
      scope === 'workspace'
        ? tableNames.flatMap((table) => {
            const rule = cascade[table].export;
            if ('skip' in rule) return [{ table, why: rule.skip }];
            return rule.in.includes('workspace')
              ? []
              : [{ table, why: "in each person's own export (Export my data), not in this one" }];
          })
        : [],
    removed: tables.flatMap((table) => {
      const rule = cascade[table].export as Open;
      return rule.never.length ? [{ table, fields: [...rule.never] }] : [];
    }),
  };
}

/** Owners and admins of the workspace. Asked on every call, so a demoted admin's next page is refused. */
async function admin(ctx: QueryCtx, workspaceId: Doc<'workspaces'>['_id']) {
  const me = await requireMember(ctx, workspaceId);
  if (me.kind !== 'human') fail('forbidden', 'Only a person can export a workspace');
  if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can export the workspace');
  return me;
}

export type ExportPage = {
  rows: Row[];
  /** Markdown, to be added to the file at `path` (a path comes back on several pages when it is long). */
  files: ExportFile[];
  /** Stored files the rows hold. The browser asks `fileLinks` for them. */
  attachments: { storageId: string; name: string }[];
  /** Rows left out, and why. */
  warnings: string[];
  /** Where the next page starts, or null when the table is done. */
  cursor: string | null;
  messageStaging?: Awaited<ReturnType<typeof stageMessage>>[];
};
const only = (rows: Row[]): ExportPage => ({ rows, files: [], attachments: [], warnings: [], cursor: null });

type Source = {
  hops: Hop[];
  root: Row;
  scope: string;
  /** The member whose access the rows are read under. It changes as a person's export moves between workspaces. */
  x: () => X;
  enter: (depth: number, row: Row) => Promise<boolean>;
  /** `sees`: rows the exporter can read. `mine`: of those, the ones that are theirs. */
  allow: 'sees' | 'mine';
  stageMessages?: boolean;
};

/** One page of a table: the walk, the check on each row, what is sent of it, and the Markdown and files it makes. */
async function serve(ctx: QueryCtx, table: TableNames, cursor: string | null, src: Source): Promise<ExportPage> {
  const { never } = cascade[table].export as Open;
  const reader = readerOf(table);
  const stageThreads = table === 'messages' && src.stageMessages;
  const warnings: string[] = [];
  const check = src.allow === 'sees' ? reader.sees : (reader.mine ?? (() => false));
  const sees = async (row: Row) => !check || await check(row as never, src.x());
  const page = await pageOf(
    walk(ctx.db as unknown as Db, src.hops, src.root, decodeCursor(cursor, src.scope), src.enter, sees),
    async (step) => {
      const x = src.x();
      const row = step.row as never;
      // A table with no `mine` has nothing of a person's in it, whatever else it holds.
      if (!(await sees(step.row))) return null;
      const sent = stageThreads
        ? without(step.row, [...never, 'parentId'])
        : without((reader.shape ? await reader.shape(row, x) : step.row) as Row, never);
      const chars = JSON.stringify(sent).length;
      if (chars > ROW_MAX) {
        warnings.push(`${table} ${step.row._id}: too large to export (${Math.ceil(chars / 1024)} KB)`);
        return null;
      }
      return { value: sent, chars };
    },
  );
  const files = new Map<string, string>();
  const attachments: ExportPage['attachments'] = [];
  // Markdown and files are made for a workspace export only, under its one exporter.
  if (src.allow === 'sees' && !stageThreads)
    for (const { step } of page.rows) {
      const row = step.row as never;
      for (const f of (await reader.text?.(row, src.x())) ?? []) files.set(f.path, (files.get(f.path) ?? '') + f.text);
      const file = reader.file?.(row);
      if (file) attachments.push({ storageId: file.storageId, name: file.name });
    }
  return {
    rows: page.rows.map((r) => r.value),
    files: [...files].map(([path, text]) => ({ path, text })),
    attachments,
    warnings,
    cursor: page.cursor && encodeCursor(src.scope, page.cursor),
    ...(stageThreads ? {
      messageStaging: await Promise.all(page.rows.map(({ step }) =>
        stageMessage(step.row as unknown as Doc<'messages'>, src.x(), src.allow === 'sees'),
      )),
    } : {}),
  };
}

function tableIn(scope: Scope, table: string): TableNames {
  if (!tablesFor(scope).includes(table as TableNames))
    fail('bad_request', `${table} is not in ${scope === 'workspace' ? 'a workspace' : 'a personal'} export`);
  return table as TableNames;
}

/* ------------------------------------------------------------------ a workspace's export */

/** What a workspace export holds, for the README and the progress bar. Owners and admins only. */
export const plan = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.any(),
  handler: async (ctx, { workspaceId }) => {
    const me = await admin(ctx, workspaceId);
    const workspace = await ctx.db.get('workspaces', workspaceId);
    if (!workspace) fail('not_found', 'No such workspace');
    return planOf('workspace', workspace.name, me.name);
  },
});

/** One page of one table of a workspace, read as the signed-in admin. Pass the last page's `cursor` for the next. */
export const page = query({
  args: { workspaceId: v.id('workspaces'), table: v.string(), cursor: cursorV, stageMessages: v.optional(v.boolean()) },
  returns: v.any(),
  handler: async (ctx, { workspaceId, table, cursor, stageMessages }): Promise<ExportPage> => {
    const me = await admin(ctx, workspaceId);
    const t = tableIn('workspace', table);
    const workspace = await ctx.db.get('workspaces', workspaceId);
    if (!workspace) fail('not_found', 'No such workspace');
    if (t === 'workspaces') return only([without(workspace, (cascade[t].export as Open).never)]);
    const hops = hopsFrom('workspaces', t, exportable);
    if (!hops) fail('bad_request', `${t} cannot be reached from a workspace`);
    const x = await exporter(ctx, me);
    const sees = async (depth: number, row: Row) => {
      const reader = readerOf(hops[depth].table);
      return reader.sees ? await reader.sees(row as never, x) : true;
    };
    return await serve(ctx, t, cursor, {
      hops,
      root: workspace,
      scope: `workspace:${workspaceId}:${me._id}:${t}`,
      x: () => x,
      enter: sees,
      allow: 'sees', stageMessages,
    });
  },
});

/**
 * Short-lived links to the files an export holds, for the files the signed-in admin can open in the app. A file
 * they cannot open comes back without a link. The links are the ones the app itself makes: signed, and good
 * for minutes (server/files.ts), and each download is checked again when it is made.
 */
export const fileLinks = query({
  args: { workspaceId: v.id('workspaces'), storageIds: v.array(v.id('_storage')) },
  returns: v.any(),
  handler: async (ctx, { workspaceId, storageIds }) => {
    const me = await admin(ctx, workspaceId);
    if (storageIds.length > LINKS_AT_ONCE) fail('bad_request', `Ask for at most ${LINKS_AT_ONCE} files at a time`);
    const out: { storageId: string; url: string | null; name?: string; size?: number; contentType?: string }[] = [];
    for (const storageId of storageIds) {
      const file = await readFileFor(ctx, me, { storageId }).catch(() => null);
      out.push(
        file
          ? { storageId, url: file.url, name: file.name, size: file.size, contentType: file.contentType }
          : { storageId, url: null },
      );
    }
    return out;
  },
});

/* ------------------------------------------------------------------ a person's own export */

export const personalPlan = query({
  args: {},
  returns: v.any(),
  handler: async (ctx) => {
    const user = await requireUser(ctx);
    return planOf('personal', user.name, user.name);
  },
});

/** The person's memberships that still hold: the same hundred the workspace switcher lists. */
async function memberships(ctx: QueryCtx, user: Doc<'users'>) {
  const found = await takeVisible(
    ctx.db.query('members').withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id)),
    100,
    (m) => !m.removed,
  );
  return found.rows;
}

/** One page of one table of the signed-in person's own data. Nothing of anyone else's is reachable from here. */
export const personalPage = query({
  args: { table: v.string(), cursor: cursorV, stageMessages: v.optional(v.boolean()) },
  returns: v.any(),
  handler: async (ctx, { table, cursor, stageMessages }): Promise<ExportPage> => {
    const user = await requireUser(ctx);
    const t = tableIn('personal', table);
    const { never } = cascade[t].export as Open;
    if (isHistoryExport(t)) {
      const page = await exportHistoryPage(ctx, user, t, cursor);
      return { ...only(page.rows), cursor: page.cursor };
    }
    if (t === 'users') return only([without(user as unknown as Row, never)]);
    if (t === 'members') return only((await memberships(ctx, user)).map((m) => without(m as unknown as Row, never)));
    if (t === 'workspaces') {
      const rows: Row[] = [];
      for (const m of await memberships(ctx, user)) {
        const w = await ctx.db.get('workspaces', m.workspaceId);
        if (w) rows.push(without(w as unknown as Row, never));
      }
      return only(rows);
    }
    // What the person wrote: down through each workspace they are in, read under their access there.
    const below = hopsFrom('workspaces', t, exportable);
    if (!below) fail('bad_request', `${t} cannot be reached from a workspace`);
    const hops: Hop[] = [
      {
        table: 'members',
        index: 'by_userId_and_workspaceId',
        eq: [['userId', '_id']],
        extra: 'workspaceId',
        next: async (m) => await ctx.db.get('workspaces', m.workspaceId),
      },
      ...below,
    ];
    let current: X | null = null;
    return await serve(ctx, t, cursor, {
      hops,
      root: user,
      scope: `personal:${user._id}:${t}`,
      x: () => current!,
      enter: async (depth, row) => {
        if (depth === 0) {
          if (row.removed) return false;
          current = await exporter(ctx, row as unknown as Doc<'members'>);
          return true;
        }
        const reader = readerOf(hops[depth].table);
        return reader.sees ? await reader.sees(row as never, current!) : true;
      },
      allow: 'mine', stageMessages,
    });
  },
});
