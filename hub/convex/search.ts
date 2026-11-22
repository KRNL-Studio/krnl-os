import { v } from 'convex/values';
import { query } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, atLeast, folderPath, memberOf } from './lib/access';
import { plain } from './lib/mentions';
import { takeVisible } from './lib/scan';
import { boardSearchRows, projectedSearchRows } from '../server/engine/runtime';

const hit = v.object({
  kind: v.union(v.literal('issue'), v.literal('doc'), v.literal('message'), v.literal('board'), v.literal('folder'), v.literal('row')),
  id: v.string(),
  url: v.optional(v.string()),
  title: v.string(),
  sub: v.string(),
  projectId: v.optional(v.id('projects')),
  channelId: v.optional(v.id('channels')),
  threadId: v.optional(v.id('messages')),
});

/** Everything matching, that you can see: issues, docs, boards, chat and folders. Each hit is
 *  checked where it is filed, so nothing in a folder that shuts you out comes back. */
export const all = query({
  args: { workspaceId: v.id('workspaces'), q: v.string() },
  returns: v.array(hit),
  handler: async (ctx, { workspaceId, q }) => {
    const me = await memberOf(ctx, workspaceId);
    const text = q.trim();
    if (!me || text.length < 2) return [];
    const ac = access(ctx, me);
    const perms = ac.at;
    const projectName = new Map<string, { name: string; key: string }>();
    const project = async (id: Id<'projects'>) => {
      if (!projectName.has(id)) {
        const p = await ctx.db.get('projects', id);
        projectName.set(id, { name: p?.name ?? '', key: p?.key ?? '' });
      }
      return projectName.get(id)!;
    };
    const out: (typeof hit.type)[] = [];

    // Each kind walks its matches and keeps the first few I can see, so hits I cannot see never crowd them out.
    const issues = await takeVisible(
      projectedSearchRows('issues', 'search_title', text, workspaceId, ['workspaceId', 'projectId', 'folderId', 'title', 'number']),
      10,
      async (i) => atLeast((await perms(i)).issues, 'view'),
    );
    for (const i of issues.rows) {
      const p = await project(i.projectId);
      out.push({ kind: 'issue', id: i._id, title: i.title, sub: `${p.key}-${i.number} · ${p.name}`, projectId: i.projectId });
    }

    // Docs match on their title as well as their text.
    const lower = text.toLowerCase();
    const seen = new Set<string>();
    const docFields = ['workspaceId', 'projectId', 'folderId', 'parentId', 'databaseRowId', 'databaseTemplateId', 'archived', 'title'] as const;
    const docVisible = async (d: Pick<Doc<'docs'>, '_id' | typeof docFields[number]>) => !seen.has(d._id) && !d.databaseRowId && !d.archived && atLeast((await perms(await ac.listPlace(d))).docs, 'view');
    const byTitle = await takeVisible(
      projectedSearchRows('docs', 'search_title', text, workspaceId, docFields),
      5,
      async (d) => d.title.toLowerCase().includes(lower) && (await docVisible(d)),
    );
    for (const d of byTitle.rows) seen.add(d._id);
    const byText = await takeVisible(
      projectedSearchRows('docs', 'search_markdown', text, workspaceId, docFields),
      10,
      docVisible,
    );
    for (const d of [...byTitle.rows, ...byText.rows]) {
      out.push({ kind: 'doc', id: d._id, title: d.title, sub: d.projectId ? (await project(d.projectId)).name : 'Doc', projectId: d.projectId });
    }

    const { searchFor } = await import('./knowledge');
    const rows = await searchFor(ctx, me, { workspaceId, workspace: true, q: text, type: 'row', paginationOpts: { numItems: 10, cursor: null } });
    for (const row of rows.page) out.push({ kind: 'row', id: row.id, title: row.title, sub: row.projectId ? (await project(row.projectId)).name : 'Database row', projectId: row.projectId, url: row.url });

    // Boards have no text index: at most 2000 active ones are read.
    const boards = await takeVisible(
      boardSearchRows(workspaceId),
      5,
      async (b) => b.name.toLowerCase().includes(lower) && atLeast((await perms(b)).boards, 'view'),
      2000,
    );
    for (const b of boards.rows) {
      out.push({ kind: 'board', id: b._id, title: b.name, sub: b.projectId ? (await project(b.projectId)).name : 'Board', projectId: b.projectId });
    }

    const folders = await ac.folders();
    let shown = 0;
    for (const f of folders.values()) {
      if (shown >= 5 || !f.name.toLowerCase().includes(lower) || !(await ac.open(f._id))) continue;
      const p = await ac.perms(f.projectId);
      if (p.chat === 'none' && p.issues === 'none' && p.docs === 'none' && p.boards === 'none') continue;
      out.push({ kind: 'folder', id: f._id, title: f.name, sub: [(await project(f.projectId)).name, folderPath(folders, f.parentId)].filter(Boolean).join(' / '), projectId: f.projectId });
      shown++;
    }

    const channels = new Map<string, Doc<'channels'>>();
    const messages = await takeVisible(
      projectedSearchRows('messages', 'search_body', text, workspaceId, ['channelId']),
      10,
      async (m) => {
        const channel = await ctx.db.get('channels', m.channelId);
        // An archived channel is out of every list, search included.
        if (!channel || channel.archivedAt || !atLeast((await perms(channel)).chat, 'view')) return false;
        channels.set(m._id, channel);
        return true;
      },
    );
    for (const found of messages.rows) {
      const m = (await ctx.db.get('messages', found._id))!;
      const channel = channels.get(m._id)!;
      const author = await ctx.db.get('members', m.authorId);
      const names = new Map<string, string>();
      for (const id of m.mentions) {
        const x = await ctx.db.get('members', id);
        if (x) names.set(id, x.name);
      }
      out.push({
        kind: 'message',
        id: m._id,
        title: plain(m.body, names).replace(/\s+/g, ' ').slice(0, 120),
        sub: `${author?.name ?? 'someone'} · ${channel.projectId ? (await project(channel.projectId)).name : '#' + channel.name}`,
        projectId: channel.projectId,
        channelId: channel._id,
        threadId: m.parentId ?? m._id,
      });
    }
    const exact = (title: string) => title.trim().toLowerCase() === lower;
    return out.sort((a, b) => Number(exact(b.title)) - Number(exact(a.title)));
  },
});
