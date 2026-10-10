import { v } from 'convex/values';
import { internalMutation } from './_generated/server';
import type { MutationCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { fail } from './lib/access';
import { pickColor, projectKey } from './lib/colors';
import { noteReply } from './lib/threads';
import { defaultChannel } from './runs';

/*
 * Bring a workspace from the first Atlas (the Mac app's ~/Atlas) into a hub
 * workspace. Run by scripts/import-atlas.mjs with deployment admin rights:
 * `npx convex run importer:workspaceLog`. Idempotent by name: running it twice
 * matches projects by name and skips issues and messages already imported.
 */

const STATUS: Record<string, Doc<'issues'>['status']> = { todo: 'todo', doing: 'in_progress', blocked: 'todo', done: 'done' };

async function memberNamed(ctx: MutationCtx, workspaceId: Id<'workspaces'>, owner: Doc<'members'>, by: string | undefined) {
  if (!by || by === 'me') return owner;
  const name = by.replace(/^@/, '').slice(0, 60);
  const existing = await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', name)).first();
  if (existing) return existing;
  // A collaborator from a share link was a name, not an account: keep the name as a
  // former member, so their words stay attributed without giving anyone access.
  const agent = by.includes('@') && !by.startsWith('@');
  const id = await ctx.db.insert('members', {
    workspaceId,
    kind: agent ? 'agent' : 'human',
    name,
    role: agent ? 'member' : 'guest',
    agent: agent ? { runtime: 'local', createdBy: owner._id } : undefined,
    removed: !agent,
  });
  if (agent) await ctx.db.insert('grants', { workspaceId, memberId: id, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' } });
  return (await ctx.db.get('members', id))!;
}

export const workspaceLog = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    projects: v.array(v.object({ id: v.string(), name: v.string(), status: v.string(), notes: v.optional(v.string()) })),
    tasks: v.array(
      v.object({
        id: v.string(),
        title: v.string(),
        status: v.string(),
        projectId: v.optional(v.string()),
        assignee: v.optional(v.string()),
        due: v.optional(v.string()),
        priority: v.optional(v.number()),
        notes: v.optional(v.string()),
        by: v.optional(v.string()),
        created: v.optional(v.number()),
        doneAt: v.optional(v.number()),
      }),
    ),
    messages: v.array(
      v.object({
        id: v.string(),
        channel: v.string(),
        by: v.string(),
        text: v.string(),
        kind: v.string(),
        needsReply: v.optional(v.boolean()),
        resolved: v.optional(v.boolean()),
        replyTo: v.optional(v.string()),
        created: v.number(),
      }),
    ),
    looseTasksProject: v.string(),
  },
  returns: v.object({ projects: v.number(), issues: v.number(), messages: v.number() }),
  handler: async (ctx, a) => {
    const ws = await ctx.db.get('workspaces', a.workspaceId);
    if (!ws) fail('not_found', 'No such workspace');
    const humans = await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws._id).eq('kind', 'human')).take(500);
    const owner = humans.find((m) => m.role === 'owner' && !m.removed);
    if (!owner) fail('bad_request', 'The workspace has no owner');

    const existing = await ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', ws._id)).take(500);
    let order = existing.reduce((m, p) => Math.max(m, p.order), 0);
    const projectFor = new Map<string, Doc<'projects'>>();
    let madeProjects = 0;
    const ensureProject = async (name: string, status = 'active', notes?: string) => {
      const found = existing.find((p) => p.name.toLowerCase() === name.toLowerCase());
      if (found) return found;
      const id = await ctx.db.insert('projects', {
        workspaceId: ws._id,
        name,
        key: projectKey(name),
        color: pickColor(name),
        status: (['active', 'paused', 'done', 'archived'].includes(status) ? status : 'active') as Doc<'projects'>['status'],
        description: notes,
        nextIssueNumber: 1,
        order: ++order,
      });
      await ctx.db.insert('channels', { workspaceId: ws._id, projectId: id, name: 'general', topic: `Talk about ${name}` });
      madeProjects++;
      const p = (await ctx.db.get('projects', id))!;
      existing.push(p);
      return p;
    };
    for (const p of a.projects) projectFor.set(p.id, await ensureProject(p.name, p.status, p.notes));
    // A project with no issues yet numbers its imports from 1.
    for (const p of projectFor.values()) {
      const any = await ctx.db.query('issues').withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', p._id)).first();
      if (!any && p.nextIssueNumber !== 1) await ctx.db.patch('projects', p._id, { nextIssueNumber: 1 });
    }

    let issues = 0;
    const sorted = [...a.tasks].sort((x, y) => (x.created ?? 0) - (y.created ?? 0));
    for (const t of sorted) {
      const project = t.projectId && projectFor.get(t.projectId) ? projectFor.get(t.projectId)! : await ensureProject(a.looseTasksProject);
      const dupe = (
        await ctx.db
          .query('issues')
          .withIndex('by_projectId_and_status_and_rank', (q) => q.eq('projectId', project._id))
          .take(1000)
      ).some((i) => i.title === t.title);
      if (dupe) continue;
      const fresh = (await ctx.db.get('projects', project._id))!;
      const status = STATUS[t.status] ?? 'todo';
      const assignee = t.assignee ? await memberNamed(ctx, ws._id, owner, t.assignee) : undefined;
      const creator = await memberNamed(ctx, ws._id, owner, t.by);
      await ctx.db.insert('issues', {
        workspaceId: ws._id,
        projectId: project._id,
        number: fresh.nextIssueNumber,
        title: t.title.slice(0, 300),
        description: t.notes,
        status,
        priority: t.priority ? Math.min(4, t.priority) : 0,
        assigneeId: assignee?.removed ? undefined : assignee?._id,
        creatorId: creator._id,
        dueDate: t.due,
        labels: t.status === 'blocked' ? ['blocked'] : [],
        rank: (issues + 1) * 1024,
        completedAt: status === 'done' ? (t.doneAt ?? t.created) : undefined,
        createdAt: t.created,
      });
      await ctx.db.patch('projects', project._id, { nextIssueNumber: fresh.nextIssueNumber + 1 });
      issues++;
    }

    let messages = 0;
    const idFor = new Map<string, Id<'messages'>>();
    for (const m of [...a.messages].sort((x, y) => x.created - y.created)) {
      const project = m.channel !== 'general' ? projectFor.get(m.channel) : undefined;
      const channelId = await defaultChannel(ctx, ws._id, project?._id);
      if (!channelId) continue;
      const recent = await ctx.db.query('messages').withIndex('by_channelId_and_parentId', (q) => q.eq('channelId', channelId)).take(2000);
      if (recent.some((x) => x.createdAt === m.created && x.body === m.text)) continue;
      const author = await memberNamed(ctx, ws._id, owner, m.by);
      const parentId = m.replyTo ? idFor.get(m.replyTo) : undefined;
      const kind = (['note', 'question', 'result', 'status'].includes(m.kind) ? m.kind : 'note') as Doc<'messages'>['kind'];
      const id = await ctx.db.insert('messages', {
        workspaceId: ws._id,
        channelId,
        parentId,
        authorId: author._id,
        body: m.text.slice(0, 20000),
        kind,
        mentions: [],
        needsReply: m.needsReply || undefined,
        resolved: m.resolved || undefined,
        createdAt: m.created,
      });
      if (parentId) {
        const root = (await ctx.db.get('messages', parentId))!;
        await noteReply(ctx, root, { authorId: author._id, at: m.created });
      }
      idFor.set(m.id, id);
      messages++;
    }
    return { projects: madeProjects, issues, messages };
  },
});

/** One board from the first Atlas, into a project (created by name if needed). */
export const board = internalMutation({
  args: { workspaceId: v.id('workspaces'), project: v.string(), name: v.string(), board: v.string() },
  returns: v.object({ boardId: v.id('boards'), created: v.boolean() }),
  handler: async (ctx, a) => {
    const ws = await ctx.db.get('workspaces', a.workspaceId);
    if (!ws) fail('not_found', 'No such workspace');
    const humans = await ctx.db.query('members').withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', ws._id).eq('kind', 'human')).take(500);
    const owner = humans.find((m) => m.role === 'owner' && !m.removed);
    if (!owner) fail('bad_request', 'The workspace has no owner');
    const projects = await ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', ws._id)).take(500);
    let project = projects.find((p) => p.name.toLowerCase() === a.project.toLowerCase());
    if (!project) {
      const id = await ctx.db.insert('projects', {
        workspaceId: ws._id,
        name: a.project,
        key: projectKey(a.project),
        color: pickColor(a.project),
        status: 'active',
        nextIssueNumber: 1,
        order: projects.reduce((m, p) => Math.max(m, p.order), 0) + 1,
      });
      await ctx.db.insert('channels', { workspaceId: ws._id, projectId: id, name: 'general', topic: `Talk about ${a.project}` });
      project = (await ctx.db.get('projects', id))!;
    }
    const existing = await ctx.db.query('boards').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', ws._id).eq('projectId', project._id)).take(500);
    const same = existing.find((b) => b.name === a.name && !b.archived);
    if (same) return { boardId: same._id, created: false };
    let theme = 'paper';
    try { theme = JSON.parse(a.board).theme ?? theme; } catch { fail('bad_request', 'Board is not valid JSON'); }
    const boardId = await ctx.db.insert('boards', {
      workspaceId: ws._id,
      projectId: project._id,
      name: a.name,
      theme,
      board: a.board,
      snapshotAt: 0,
      createdBy: owner._id,
      updatedBy: owner._id,
      updatedAt: Date.now(),
      archived: false,
    });
    return { boardId, created: true };
  },
});

export const uploadUrl = internalMutation({ args: {}, returns: v.string(), handler: async (ctx) => ctx.storage.generateUploadUrl() });

export const attachMedia = internalMutation({
  args: { boardId: v.id('boards'), name: v.string(), storageId: v.id('_storage') },
  returns: v.null(),
  handler: async (ctx, { boardId, name, storageId }) => {
    const existing = await ctx.db.query('boardMedia').withIndex('by_boardId_and_name', (q) => q.eq('boardId', boardId).eq('name', name)).unique();
    if (existing) await ctx.storage.delete(storageId);
    else await ctx.db.insert('boardMedia', { boardId, name, storageId });
    return null;
  },
});
