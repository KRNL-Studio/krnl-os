/*
 * Cloud agents: members that think on the server with the workspace's own
 * model key. Mention one, or assign it an issue, and it reads the thread or
 * the issue, works through tools that are the same calls a local agent makes
 * (agentApi), and answers where it was asked. Each turn is a run, so it shows
 * up beside the local agents' runs.
 */
import { v } from 'convex/values';
import { generateText, stepCountIs, tool } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import { internal } from './_generated/api';
import { internalAction, internalMutation, mutation } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { assertCan, fail, requireMember } from './lib/access';
import { plain } from './lib/mentions';
import { open } from './secrets';
import { defaultChannel, finish } from './runs';
import { post } from './messages';

export const DEFAULT_MODEL = 'claude-sonnet-5';
const MAX_STEPS = 12;

const providerOf = (model: string) => (/^(gpt|o\d|chatgpt)/i.test(model) ? 'openai' : 'anthropic');

/** Gather what the agent needs to see, and open a run for this turn. */
export const begin = internalMutation({
  args: {
    agentId: v.id('members'),
    byId: v.id('members'),
    channelId: v.optional(v.id('channels')),
    rootId: v.optional(v.id('messages')),
    messageId: v.optional(v.id('messages')),
    issueId: v.optional(v.id('issues')),
  },
  returns: v.union(
    v.null(),
    v.object({
      runId: v.id('runs'),
      workspaceId: v.id('workspaces'),
      model: v.string(),
      instructions: v.string(),
      context: v.string(),
      sealedKey: v.union(v.string(), v.null()),
      provider: v.string(),
    }),
  ),
  handler: async (ctx, a) => {
    const agent = await ctx.db.get('members', a.agentId);
    const by = await ctx.db.get('members', a.byId);
    if (!agent || agent.removed || agent.agent?.runtime !== 'cloud' || !by) return null;
    const workspace = (await ctx.db.get('workspaces', agent.workspaceId))!;
    const names = async (ids: Id<'members'>[]) => {
      const m = new Map<string, string>();
      for (const id of ids) {
        const x = await ctx.db.get('members', id);
        if (x) m.set(id, x.name);
      }
      return m;
    };

    const parts: string[] = [];
    let projectId: Id<'projects'> | undefined;
    let channelId = a.channelId;
    if (a.rootId) {
      const root = await ctx.db.get('messages', a.rootId);
      const replies = root ? await ctx.db.query('messages').withIndex('by_parentId', (q) => q.eq('parentId', root._id)).take(60) : [];
      const channel = root ? await ctx.db.get('channels', root.channelId) : null;
      projectId = channel?.projectId;
      channelId = channel?._id;
      const project = projectId ? await ctx.db.get('projects', projectId) : null;
      parts.push(`Conversation in ${project ? `${project.name} ` : ''}#${channel?.name ?? 'chat'} (thread id ${a.rootId}):`);
      for (const m of [root, ...replies]) {
        if (!m) continue;
        const author = await ctx.db.get('members', m.authorId);
        parts.push(`${author?.name ?? 'someone'}${author?.kind === 'agent' ? ' (agent)' : ''}: ${plain(m.body, await names(m.mentions))}`);
      }
    }
    if (a.issueId) {
      const issue = await ctx.db.get('issues', a.issueId);
      if (issue) {
        projectId = issue.projectId;
        const project = (await ctx.db.get('projects', issue.projectId))!;
        const assignee = issue.assigneeId ? await ctx.db.get('members', issue.assigneeId) : null;
        parts.push(
          `Issue ${project.key}-${issue.number} in ${project.name}: ${issue.title}`,
          `Status: ${issue.status}. Priority: ${issue.priority}. Assignee: ${assignee?.name ?? 'nobody'}.${issue.dueDate ? ` Due ${issue.dueDate}.` : ''}`,
          issue.description ? `Description:\n${issue.description}` : 'No description.',
        );
        const activity = await ctx.db.query('issueActivity').withIndex('by_issueId', (q) => q.eq('issueId', issue._id)).take(40);
        for (const x of activity) {
          const author = await ctx.db.get('members', x.authorId);
          parts.push(`${author?.name}: ${x.body}`);
        }
      }
    }
    if (!parts.length) return null;

    const runId = await ctx.db.insert('runs', {
      workspaceId: agent.workspaceId,
      agentId: agent._id,
      requestedBy: by._id,
      // What was asked, as the run's label: the message itself, or the issue.
      prompt: await (async () => {
        const m = a.messageId ? await ctx.db.get('messages', a.messageId) : null;
        return (m ? plain(m.body, await names(m.mentions)) : parts[0]).slice(0, 500);
      })(),
      projectId,
      issueId: a.issueId,
      channelId: channelId ?? (await defaultChannel(ctx, agent.workspaceId, projectId)),
      status: 'running',
      device: 'cloud',
      startedAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
    });
    const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', agent._id)).unique();
    if (status) await ctx.db.patch('agentStatus', status._id, { doing: 'thinking', lastSeen: Date.now() });
    else await ctx.db.insert('agentStatus', { memberId: agent._id, workspaceId: agent.workspaceId, doing: 'thinking', runner: false, device: 'cloud', lastSeen: Date.now() });

    const model = agent.agent.model || DEFAULT_MODEL;
    const provider = providerOf(model);
    const secret = await ctx.db.query('secrets').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', agent.workspaceId).eq('name', provider)).unique();
    return {
      runId,
      workspaceId: agent.workspaceId,
      model,
      provider,
      sealedKey: secret?.ciphertext ?? null,
      instructions: [
        `You are ${agent.name}, an AI agent and a member of the "${workspace.name}" workspace in Atlas, where people and agents share chat, issues and docs.`,
        `${by.name} just addressed you. Do what they asked, using the tools. Be brief and concrete in what you write back.`,
        a.rootId ? 'Answer with the reply tool; it posts in the thread you were mentioned in.' : 'Report back with a comment on the issue.',
        'Ask with needs_reply only when you truly cannot continue without an answer.',
        agent.agent.instructions ? `Your standing instructions:\n${agent.agent.instructions}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      context: parts.join('\n'),
    };
  },
});

export const end = internalMutation({
  args: { runId: v.id('runs'), ok: v.boolean(), note: v.optional(v.string()), answered: v.boolean(), rootId: v.optional(v.id('messages')), issueId: v.optional(v.id('issues')) },
  returns: v.null(),
  handler: async (ctx, { runId, ok, note, answered, rootId }) => {
    const run = await ctx.db.get('runs', runId);
    if (!run || run.endedAt) return null;
    const agent = (await ctx.db.get('members', run.agentId))!;
    // Said nothing through the tools: its final words are the answer.
    if (!answered && note && run.channelId) {
      await post(ctx, agent, { channelId: run.channelId, parentId: rootId, body: note.slice(0, 20000), kind: ok ? 'result' : 'note', issueId: run.issueId, runId });
    }
    // The reply already reached whoever asked; only a failure needs its own inbox item.
    if (ok) await ctx.db.patch('runs', runId, { status: 'done', tail: note?.slice(-4000), endedAt: Date.now() });
    else await finish(ctx, run, 'failed', undefined, note);
    const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', agent._id)).unique();
    if (status) await ctx.db.patch('agentStatus', status._id, { doing: 'idle', lastSeen: Date.now() });
    return null;
  },
});

export const respond = internalAction({
  args: {
    agentId: v.id('members'),
    byId: v.id('members'),
    channelId: v.optional(v.id('channels')),
    rootId: v.optional(v.id('messages')),
    messageId: v.optional(v.id('messages')),
    issueId: v.optional(v.id('issues')),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const turn = await ctx.runMutation(internal.cloud.begin, a);
    if (!turn) return null;
    let answered = false;
    if (!turn.sealedKey) {
      await ctx.runMutation(internal.cloud.end, {
        runId: turn.runId,
        ok: false,
        answered: false,
        rootId: a.rootId,
        note: `I need an ${turn.provider === 'openai' ? 'OpenAI' : 'Anthropic'} API key before I can work. An owner can add one in Settings → Agents.`,
      });
      return null;
    }
    const apiKey = await open(turn.sealedKey);
    const model = turn.provider === 'openai' ? createOpenAI({ apiKey })(turn.model) : createAnthropic({ apiKey })(turn.model);
    const call = (action: string, args: Record<string, unknown>) =>
      ctx.runMutation(internal.agentApi.callAs, { memberId: a.agentId, action, args }).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }));

    const tools = {
      reply: tool({
        description: 'Post your answer where you were asked: in the thread, or as a comment on the issue.',
        inputSchema: z.object({ text: z.string(), needs_reply: z.boolean().optional() }),
        execute: async ({ text, needs_reply }) => {
          answered = true;
          if (a.rootId) return call('post', { reply_to: a.rootId, text, needs_reply, kind: needs_reply ? 'question' : 'result' });
          if (a.issueId) return call('issue_comment', { id: a.issueId, text });
          return call('post', { text, kind: 'result' });
        },
      }),
      list_issues: tool({
        description: 'List open issues, optionally in one project.',
        inputSchema: z.object({ project: z.string().optional(), assignee: z.string().optional() }),
        execute: (x) => call('issues', x),
      }),
      create_issue: tool({
        description: 'File a new issue in a project.',
        inputSchema: z.object({ project: z.string(), title: z.string(), description: z.string().optional(), assignee: z.string().optional(), priority: z.number().int().min(0).max(4).optional(), due: z.string().optional() }),
        execute: (x) => call('issue_add', x),
      }),
      update_issue: tool({
        description: 'Change an issue (by key like VAL-3): status (backlog|todo|in_progress|in_review|done|canceled), assignee, priority, due, or add a comment.',
        inputSchema: z.object({ id: z.string(), status: z.string().optional(), assignee: z.string().optional(), priority: z.number().int().optional(), due: z.string().optional(), comment: z.string().optional() }),
        execute: (x) => call('issue_update', x),
      }),
      list_docs: tool({ description: 'List docs, optionally in one project.', inputSchema: z.object({ project: z.string().optional() }), execute: (x) => call('docs', x) }),
      read_doc: tool({
        description: 'Read a doc as Markdown, by id or title.',
        inputSchema: z.object({ id: z.string(), project: z.string().optional() }),
        execute: (x) => call('doc_read', x),
      }),
      write_doc: tool({
        description: 'Write Markdown into a doc (created if no doc has that title). mode "replace" rewrites it, "append" adds to the end.',
        inputSchema: z.object({ title: z.string(), markdown: z.string(), mode: z.enum(['replace', 'append']).default('append'), project: z.string().optional() }),
        execute: async ({ title, markdown, mode, project }) => {
          try {
            const { docId, created } = await ctx.runMutation(internal.agentApi.prepareDocWriteAs, { memberId: a.agentId, args: { title, markdown, project } });
            if (!created) await ctx.runAction(internal.docsNode.writeMarkdown, { docId, markdown, mode });
            return { ok: true, id: docId, created };
          } catch (e) {
            return { error: String((e as Error)?.message ?? e) };
          }
        },
      }),
      read_thread: tool({ description: 'Read a whole chat thread by message id.', inputSchema: z.object({ id: z.string() }), execute: (x) => call('thread', x) }),
      members: tool({ description: 'Who is in the workspace: people and agents.', inputSchema: z.object({}), execute: () => call('members', {}) }),
    };

    try {
      const result = await generateText({
        model,
        system: turn.instructions,
        prompt: turn.context,
        tools,
        stopWhen: stepCountIs(MAX_STEPS),
        abortSignal: AbortSignal.timeout(5 * 60_000),
      });
      await ctx.runMutation(internal.cloud.end, { runId: turn.runId, ok: true, answered, rootId: a.rootId, note: result.text || (answered ? undefined : 'Done.') });
    } catch (e) {
      const message = String((e as Error)?.message ?? e).slice(0, 500);
      await ctx.runMutation(internal.cloud.end, { runId: turn.runId, ok: false, answered, rootId: a.rootId, note: `I could not finish: ${message}` });
    }
    return null;
  },
});

/** Make a cloud agent: a member that thinks with this workspace's model key. */
export const createAgent = mutation({
  args: { workspaceId: v.id('workspaces'), name: v.string(), model: v.optional(v.string()), instructions: v.optional(v.string()) },
  returns: v.id('members'),
  handler: async (ctx, { workspaceId, name, model, instructions }) => {
    const me = await requireMember(ctx, workspaceId);
    await assertCan(ctx, me, undefined, 'agents', 'edit');
    if (me.role === 'guest') fail('forbidden', 'Guests cannot add agents');
    const clean = name.trim().slice(0, 60);
    if (!clean || /[<>\n]/.test(clean)) fail('bad_request', 'Give the agent a name');
    const taken = await ctx.db.query('members').withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', workspaceId).eq('name', clean)).first();
    if (taken && !taken.removed) fail('conflict', `There is already a member called ${clean}`);
    const id = await ctx.db.insert('members', {
      workspaceId,
      kind: 'agent',
      name: clean,
      role: 'member',
      agent: { runtime: 'cloud', model: model?.trim() || DEFAULT_MODEL, instructions: instructions?.slice(0, 8000), createdBy: me._id },
    });
    await ctx.db.insert('grants', {
      workspaceId,
      memberId: id,
      perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'view', agents: 'view' },
    });
    return id;
  },
});

export const updateAgent = mutation({
  args: { memberId: v.id('members'), model: v.optional(v.string()), instructions: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { memberId, model, instructions }) => {
    const agent = await ctx.db.get('members', memberId);
    if (!agent || agent.kind !== 'agent' || !agent.agent) fail('not_found', 'No such agent');
    const me = await requireMember(ctx, agent.workspaceId);
    await assertCan(ctx, me, undefined, 'agents', 'edit');
    await ctx.db.patch('members', memberId, {
      agent: { ...agent.agent, ...(model !== undefined ? { model: model.trim() || DEFAULT_MODEL } : {}), ...(instructions !== undefined ? { instructions: instructions.slice(0, 8000) } : {}) },
    });
    return null;
  },
});
