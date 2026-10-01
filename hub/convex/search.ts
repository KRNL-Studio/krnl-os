import { v } from 'convex/values';
import { query } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { atLeast, memberOf, permsFor } from './lib/access';
import { plain } from './lib/mentions';

const hit = v.object({
  kind: v.union(v.literal('issue'), v.literal('doc'), v.literal('message'), v.literal('board')),
  id: v.string(),
  title: v.string(),
  sub: v.string(),
  projectId: v.optional(v.id('projects')),
  channelId: v.optional(v.id('channels')),
  threadId: v.optional(v.id('messages')),
});

/** Everything matching, that you can see: issues, docs, boards and chat. */
export const all = query({
  args: { workspaceId: v.id('workspaces'), q: v.string() },
  returns: v.array(hit),
  handler: async (ctx, { workspaceId, q }) => {
    const me = await memberOf(ctx, workspaceId);
    const text = q.trim();
    if (!me || text.length < 2) return [];
    const permCache = new Map<string, Awaited<ReturnType<typeof permsFor>>>();
    const perms = async (projectId?: Id<'projects'>) => {
      const k = projectId ?? '';
      if (!permCache.has(k)) permCache.set(k, await permsFor(ctx, me, projectId));
      return permCache.get(k)!;
    };
    const projectName = new Map<string, { name: string; key: string }>();
    const project = async (id: Id<'projects'>) => {
      if (!projectName.has(id)) {
        const p = await ctx.db.get('projects', id);
        projectName.set(id, { name: p?.name ?? '', key: p?.key ?? '' });
      }
      return projectName.get(id)!;
    };
    const out: (typeof hit.type)[] = [];

    const issues = await ctx.db.query('issues').withSearchIndex('search_title', (s) => s.search('title', text).eq('workspaceId', workspaceId)).take(10);
    for (const i of issues) {
      if (!atLeast((await perms(i.projectId)).issues, 'view')) continue;
      const p = await project(i.projectId);
      out.push({ kind: 'issue', id: i._id, title: i.title, sub: `${p.key}-${i.number} · ${p.name}`, projectId: i.projectId });
    }

    // Docs match on their title as well as their text; the text index only knows the body.
    const lower = text.toLowerCase();
    const seen = new Set<string>();
    const docRows = await ctx.db.query('docs').withIndex('by_workspaceId_and_projectId', (q2) => q2.eq('workspaceId', workspaceId)).take(500);
    const docs = [
      ...docRows.filter((d) => d.title.toLowerCase().includes(lower)).slice(0, 5),
      ...(await ctx.db.query('docs').withSearchIndex('search_markdown', (s) => s.search('markdown', text).eq('workspaceId', workspaceId)).take(10)),
    ];
    for (const d of docs) {
      if (seen.has(d._id) || d.archived || !atLeast((await perms(d.projectId)).docs, 'view')) continue;
      seen.add(d._id);
      out.push({ kind: 'doc', id: d._id, title: d.title, sub: d.projectId ? (await project(d.projectId)).name : 'Doc', projectId: d.projectId });
    }

    const boards = await ctx.db.query('boards').withIndex('by_workspaceId_and_projectId', (q2) => q2.eq('workspaceId', workspaceId)).take(500);
    for (const b of boards) {
      if (b.archived || !b.name.toLowerCase().includes(lower)) continue;
      if (!atLeast((await perms(b.projectId)).boards, 'view')) continue;
      out.push({ kind: 'board', id: b._id, title: b.name, sub: b.projectId ? (await project(b.projectId)).name : 'Board', projectId: b.projectId });
      if (out.filter((x) => x.kind === 'board').length >= 5) break;
    }

    const messages = await ctx.db.query('messages').withSearchIndex('search_body', (s) => s.search('body', text).eq('workspaceId', workspaceId)).take(10);
    for (const m of messages) {
      const channel = await ctx.db.get('channels', m.channelId);
      if (!channel || !atLeast((await perms(channel.projectId)).chat, 'view')) continue;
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
    return out;
  },
});
