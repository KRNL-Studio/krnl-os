import { v } from 'convex/values';
import { internalMutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { agentFor, HEARTBEAT_MS } from './agentApi';
import { access, fail, memberOf } from './lib/access';
import { claimLapsesAt } from './lib/claims';

/*
 * Interactive Claude Code and Codex sessions on a device (KOB-13). The MCP server sends its CLI's own session id
 * with each call (`session` next to `agent`), and the first call from a new id adds the session under its device
 * agent: there is no separate sign-up. Every session on a device holds the same key, so this keeps honest sessions
 * apart; it is not a security boundary. A run has its own token and identity and records no session.
 */

export const SESSION = v.object({
  cli: v.union(v.literal('claude'), v.literal('codex')),
  id: v.string(),
  cwd: v.optional(v.string()),
});
export type SessionRef = { cli: 'claude' | 'codex'; id: string; cwd?: string };

/** How long the Agents page lists a session after it was last seen. */
export const SESSION_DAYS = 7;
const SESSION_ID = /^[A-Za-z0-9-]{8,100}$/;
const SHORTEST = 4;

/** The folder's own name: a path says more about the device than the Agents page needs. */
const folderName = (cwd: string | undefined) => cwd?.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 80);

/** The shortest start of the id, from 4 characters, that no other session of this agent has. */
async function handleFor(ctx: MutationCtx, agentId: Id<'members'>, id: string) {
  const chars = id.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (let n = SHORTEST; n <= chars.length; n++) {
    const handle = chars.slice(0, n);
    const taken = await ctx.db
      .query('liveSessions')
      .withIndex('by_agentId_and_handle', (q) => q.eq('agentId', agentId).eq('handle', handle))
      .first();
    if (!taken) return handle;
  }
  return chars;
}

/** Note that a session of this agent called. A write at most every HEARTBEAT_MS, unless its folder changed. */
export async function sessionSeen(ctx: MutationCtx, me: Doc<'members'>, key: Doc<'apiKeys'>, session: SessionRef) {
  if (!SESSION_ID.test(session.id)) fail('bad_request', 'session.id must be the CLI’s own session id');
  const now = Date.now();
  const cwd = folderName(session.cwd);
  const row = await ctx.db
    .query('liveSessions')
    .withIndex('by_agentId_and_cliSessionId', (q) => q.eq('agentId', me._id).eq('cliSessionId', session.id))
    .unique();
  if (row) {
    if (now - row.lastSeenAt < HEARTBEAT_MS && (cwd === undefined || cwd === row.cwd) && row.endedAt === undefined) return row._id;
    await ctx.db.patch('liveSessions', row._id, { lastSeenAt: now, endedAt: undefined, ...(cwd !== undefined ? { cwd } : {}) });
    return row._id;
  }
  return await ctx.db.insert('liveSessions', {
    workspaceId: me.workspaceId,
    agentId: me._id,
    keyId: key._id,
    ownerId: key.createdBy,
    cli: session.cli,
    cliSessionId: session.id,
    handle: await handleFor(ctx, me._id, session.id),
    ...(cwd !== undefined ? { cwd } : {}),
    startedAt: now,
    lastSeenAt: now,
  });
}

/** Called by the agent API before the action itself, so reads (which cannot write) note the session too. Returns the
 *  session, for the action to act as (a claim belongs to a session, KOB-14). */
export const seen = internalMutation({
  args: { tokenHash: v.string(), agent: v.string(), session: SESSION },
  returns: v.union(v.id('liveSessions'), v.null()),
  handler: async (ctx, { tokenHash, agent, session }) => {
    const { caller, me } = await agentFor(ctx, tokenHash, agent);
    return caller.run ? null : await sessionSeen(ctx, me, caller.key, session);
  },
});

const listed = v.object({
  _id: v.id('liveSessions'),
  agentId: v.id('members'),
  cli: v.union(v.literal('claude'), v.literal('codex')),
  handle: v.string(),
  cwd: v.optional(v.string()),
  startedAt: v.number(),
  lastSeenAt: v.number(),
  /** The issue it holds the claim on, when it does and the viewer can see it (KOB-15). */
  issue: v.optional(v.object({ _id: v.id('issues'), projectId: v.id('projects'), key: v.string(), title: v.string() })),
});

/** The caller's own devices' sessions seen in the last week, newest first. Nobody else's are shown. */
export const mine = query({
  args: { workspaceId: v.id('workspaces') },
  returns: v.array(listed),
  handler: async (ctx, { workspaceId }) => {
    const me = await memberOf(ctx, workspaceId);
    if (!me || me.kind !== 'human') return [];
    const since = Date.now() - SESSION_DAYS * 24 * 60 * 60_000;
    const rows = await ctx.db
      .query('liveSessions')
      .withIndex('by_ownerId_and_lastSeenAt', (q) => q.eq('ownerId', me._id).gt('lastSeenAt', since))
      .order('desc')
      .take(100);
    const sees = access(ctx, me);
    const out = [];
    for (const { _id, agentId, cli, handle, cwd, startedAt, lastSeenAt, issueId } of rows) {
      out.push({ _id, agentId, cli, handle, cwd, startedAt, lastSeenAt, issue: issueId ? await claimedBy(ctx, _id, issueId, sees) : undefined });
    }
    return out;
  },
});

/** The issue a session last claimed, while the claim is still its own and live, and the viewer can see the issue. */
async function claimedBy(ctx: QueryCtx, sessionId: Id<'liveSessions'>, issueId: Id<'issues'>, sees: ReturnType<typeof access>) {
  const issue = await ctx.db.get('issues', issueId);
  if (!issue?.claim || issue.claim.sessionId !== sessionId || Date.now() >= (await claimLapsesAt(ctx, issue.claim))) return undefined;
  if (!(await sees.can(issue, 'issues', 'view'))) return undefined;
  const project = await ctx.db.get('projects', issue.projectId);
  return project ? { _id: issue._id, projectId: project._id, key: `${project.key}-${issue.number}`, title: issue.title } : undefined;
}
