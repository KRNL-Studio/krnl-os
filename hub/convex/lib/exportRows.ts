import type { Doc, Id, TableNames } from '../_generated/dataModel';
import type { QueryCtx } from '../_generated/server';
import { access, atLeast, folderPath, visibleProjectIds } from './access';
import { docFile, issueFile, messageBlock, messageThreadKey, slug, shortId, type ExportFile } from '../../shared/exportFormat';

/*
 * What an exporter may read, table by table. The export walk (lib/exportWalk.ts) finds rows; this says
 * which of them are the exporter's to see, what is sent of each, and what Markdown it makes. Every check
 * is the one the app itself makes for the same row (lib/access.ts `access`), asked of the member who is
 * exporting, so an export holds no more than that member can open in the app.
 *
 * A table with no `sees` is shown whenever the parent it was found beneath is: the walk only goes
 * into a parent that passed its own check.
 */

type Ctx = QueryCtx;

/** Activity written into one issue's Markdown at most; the rest is in the table. */
const ACTIVITY_SHOWN = 500;

/** The member who is exporting, and what they can read, read once however many rows are checked. */
export async function exporter(ctx: Ctx, me: Doc<'members'>) {
  const ac = access(ctx, me);
  const projects = await visibleProjectIds(ctx, me);
  const cache = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, make: () => Promise<T>) => {
    if (!cache.has(key)) cache.set(key, make());
    return cache.get(key) as Promise<T>;
  };
  const get = <T extends TableNames>(table: T, id: Id<T>) => once(`${table}/${id}`, () => ctx.db.get(table, id));
  const inWorkspace = (row: { workspaceId: Id<'workspaces'> } | null): row is { workspaceId: Id<'workspaces'> } =>
    !!row && row.workspaceId === me.workspaceId;

  const x = {
    ctx,
    me,
    ac,
    get,
    once,
    /** A project the exporter can see; none (the whole workspace) always. */
    projectOk: (id?: Id<'projects'>) => id === undefined || projects === 'all' || projects.has(id),
    /** A member's name as the app shows it, removed members included. */
    name: async (id?: Id<'members'>) => (id ? ((await get('members', id))?.name ?? 'Someone') : 'Someone'),
    /** A project's key, or `workspace` for what belongs to no project. */
    scopeKey: async (id?: Id<'projects'>) => (id ? ((await get('projects', id))?.key ?? 'project') : 'workspace'),
    /** What a project's integrations and sites need: that the exporter can read its issues. */
    issuesOpen: async (id: Id<'projects'>) => atLeast((await ac.perms(id)).issues, 'view'),
    channelOk: (id: Id<'channels'>) =>
      once(`ok/channels/${id}`, async () => {
        const c = await get('channels', id);
        return !!c && inWorkspace(c) && x.projectOk(c.projectId) && (await ac.can(c, 'chat', 'view'));
      }),
    issueOk: (id: Id<'issues'>) =>
      once(`ok/issues/${id}`, async () => {
        const i = await get('issues', id);
        return !!i && inWorkspace(i) && x.projectOk(i.projectId) && (await ac.can(i, 'issues', 'view'));
      }),
    docOk: (id: Id<'docs'>) =>
      once(`ok/docs/${id}`, async () => {
        const d = await get('docs', id);
        if (!d || !inWorkspace(d) || !x.projectOk(d.projectId)) return false;
        return atLeast((await ac.at(await ac.listPlace(d))).docs, 'view');
      }),
    databaseOk: (id: Id<'databases'>) =>
      once(`ok/databases/${id}`, async () => {
        const d = await get('databases', id);
        return !!d && inWorkspace(d) && !d.archived && x.projectOk(d.projectId) && (await ac.can(d, 'docs', 'view'));
      }),
    /** A row of a database the exporter can open, and not archived. */
    rowOk: (id: Id<'databaseRows'>) =>
      once(`ok/databaseRows/${id}`, async () => {
        const r = await get('databaseRows', id);
        return !!r && !r.archived && (await x.databaseOk(r.databaseId));
      }),
  };
  return x;
}
export type X = Awaited<ReturnType<typeof exporter>>;

export type Reader<T extends TableNames> = {
  /** Whether the exporter may read this row, beyond being able to read the parent it hangs from. */
  sees?: (row: Doc<T>, x: X) => boolean | Promise<boolean>;
  /** In a person's own export: whether this row is one of theirs. Only tables that carry some have it. */
  mine?: (row: Doc<T>, x: X) => boolean | Promise<boolean>;
  /** The row as it is sent, when that is less than the row. Fields the map says never leave are removed after. */
  shape?: (row: Doc<T>, x: X) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The stored file a row holds, for the media tables. */
  file?: (row: Doc<T>) => { storageId: Id<'_storage'>; name: string };
  /** The Markdown files a row makes. Chunks for one path are joined in the order they come. */
  text?: (row: Doc<T>, x: X) => Promise<ExportFile[]>;
};

const REMOVED_MEMBER = ['_id', '_creationTime', 'workspaceId', 'kind', 'name', 'role', 'removed'] as const;

export const readers: { [T in TableNames]?: Reader<T> } = {
  members: {
    // A member who left stays on what they wrote, by name. The rest of their row is not sent.
    shape: (m) =>
      m.removed ? Object.fromEntries(REMOVED_MEMBER.map((k) => [k, (m as Record<string, unknown>)[k]])) : m,
  },
  projects: { sees: (p, x) => x.projectOk(p._id) },
  folders: { sees: (f, x) => x.ac.open(f._id) },
  channels: { sees: (c, x) => x.channelOk(c._id) },
  messages: {
    sees: (m, x) => x.channelOk(m.channelId),
    mine: async (m, x) => m.authorId === x.me._id && !m.deletedAt && (await x.channelOk(m.channelId)),
    shape: async (m, x) => {
      if (!m.parentId) return m;
      const root = await x.get('messages', m.parentId);
      if (root && root.channelId === m.channelId && root.workspaceId === m.workspaceId) return m;
      const standalone = { ...m };
      delete standalone.parentId;
      return standalone;
    },
    text: async (m, x) => {
      const dir = await messageDir(m, x);
      const parent = m.parentId ? await x.get('messages', m.parentId) : null;
      const root = parent?.channelId === m.channelId && parent.workspaceId === m.workspaceId ? parent : null;
      return [
        messageBlock(m, {
          author: await x.name(m.authorId),
          channelDir: dir,
          replyTo: root ? { author: await x.name(root.authorId), at: root.createdAt ?? root._creationTime } : undefined,
        }),
      ];
    },
  },
  issues: {
    sees: (i, x) => x.issueOk(i._id),
    text: async (i, x) => {
      const project = await x.get('projects', i.projectId);
      const rows = await x.ctx.db
        .query('issueActivity')
        .withIndex('by_issueId', (q) => q.eq('issueId', i._id))
        .take(ACTIVITY_SHOWN + 1);
      const comments = [];
      for (const a of rows.slice(0, ACTIVITY_SHOWN))
        comments.push({
          author: a.authorId ? await x.name(a.authorId) : (a.github?.login ?? 'GitHub'),
          at: a._creationTime,
          kind: a.kind,
          body: a.body,
        });
      return [
        issueFile(i, {
          key: `${project?.key ?? 'ISSUE'}-${i.number}`,
          project: project?.key,
          assignee: i.assigneeId ? await x.name(i.assigneeId) : undefined,
          creator: await x.name(i.creatorId),
          comments,
          more: rows.length > ACTIVITY_SHOWN,
        }),
      ];
    },
  },
  issueActivity: { mine: (a, x) => a.kind === 'comment' && a.authorId === x.me._id },
  // Reached through the project the key was in, so the issue is checked where it is now.
  issueMoves: { sees: (m, x) => x.issueOk(m.issueId) },
  issueMedia: { file: (m) => ({ storageId: m.storageId, name: m.name }) },
  sites: { sees: async (s, x) => !s.archived && (await x.issuesOpen(s.projectId)) },
  githubRepos: { sees: (r, x) => x.issuesOpen(r.projectId) },
  changelogEntries: {
    sees: (e, x) => x.issuesOpen(e.projectId),
    // The issues a release finished, those the exporter can open: the changelog in the app leaves out the rest.
    shape: async (e, x) => ({
      ...e,
      issueIds: (await Promise.all(e.issueIds.map(async (id) => ((await x.issueOk(id)) ? id : null)))).filter(Boolean),
    }),
  },
  docs: {
    sees: (d, x) => x.docOk(d._id),
    text: async (d, x) => {
      const folders = await x.ac.folders();
      const place = await x.ac.listPlace(d);
      return [
        docFile(d, {
          project: d.projectId ? await x.scopeKey(d.projectId) : undefined,
          folder: folderPath(folders, place.folderId),
          updatedBy: await x.name(d.updatedBy),
          docType: d.docType,
          status: d.status,
          tags: d.tags,
          archived: d.archived,
        }),
      ];
    },
  },
  // A link between pages is the exporter's only if both ends are.
  docLinks: { sees: async (l, x) => (await x.docOk(l.fromId)) && (await x.docOk(l.toId)) },
  docMedia: { sees: (m, x) => x.docOk(m.docId), file: (m) => ({ storageId: m.storageId, name: m.name }) },
  databases: { sees: (d, x) => x.databaseOk(d._id) },
  databaseRows: { sees: (r) => !r.archived },
  databaseComments: { mine: (c, x) => c.by === x.me._id },
  databaseRelationEdges: { sees: (e, x) => x.rowOk(e.targetId) },
  // A view only its maker sees stays with its maker.
  databaseViews: { sees: (v, x) => v.visibility !== 'personal' || v.createdBy === x.me._id },
  databaseChanges: { sees: (c, x) => x.rowOk(c.rowId) },
  boards: { sees: async (b, x) => !b.archived && x.projectOk(b.projectId) && (await x.ac.can(b, 'boards', 'view')) },
  boardMedia: { file: (m) => ({ storageId: m.storageId, name: m.name }) },
  boardComments: { mine: (c, x) => c.by === x.me._id },
  runs: { sees: (r, x) => x.ac.runVisible(r) },
};

/** A table's reader, whatever it has. */
export const readerOf = <T extends TableNames>(table: T): Reader<T> => readers[table] ?? {};

/** A row without the fields the map says never leave the server. */
export function without<R extends Record<string, unknown>>(row: R, never: readonly string[]): R {
  if (!never.length) return row;
  const out: Record<string, unknown> = { ...row };
  for (const field of never) delete out[field];
  return out as R;
}

async function messageDir(m: Doc<'messages'>, x: X) {
  const channel = await x.get('channels', m.channelId);
  return `${await x.scopeKey(channel?.projectId)}/${channel ? slug(channel.name) : `channel-${shortId(m.channelId)}`}`;
}

/** A reference that can link only to a message staged in the same channel and workspace. */
export async function stageMessage(m: Doc<'messages'>, x: X, markdown: boolean) {
  const key = await messageThreadKey(m.workspaceId, m.channelId, m._id);
  const parent = m.parentId ? await messageThreadKey(m.workspaceId, m.channelId, m.parentId) : undefined;
  return {
    key, ...(parent ? { parent } : {}),
    ...(markdown ? { author: await x.name(m.authorId), channelDir: await messageDir(m, x) } : {}),
  };
}
