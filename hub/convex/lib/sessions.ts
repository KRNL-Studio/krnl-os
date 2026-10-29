import type { MutationCtx } from '../_generated/server';
import type { Doc, Id } from '../_generated/dataModel';
import { deviceFor } from './runPolicy';

/* An agent keeps its conversation in a thread, or about an issue: a follow-up resumes the CLI session
   (claude --resume, codex exec resume) on its device, so it remembers what was said. A session's
   transcript holds everything said in it, so it is resumed only for exactly the audience it was made
   for: the same accountable people (whoever started each run, lib/access.ts starterFor) and the same
   folder, by the same agent on the same device under the same owner. Anything else starts fresh, so
   a run someone else starts never reads a session that saw another person's requests or a folder
   they are not in. Sessions are also started fresh after a quiet day or twenty turns, to keep the
   cost of a long transcript bounded, and when a person writes "@agent /new". An interactive session
   named in a mention is resumed too, once it has ended, for its owner only (mayResumeLive). */

export const SESSION_IDLE_MS = 86_400_000;
export const SESSION_TURNS = 20;
const SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;

/** What a run's session is filed under: none for a run with no thread or issue. The audience names
 *  both folders a run can read from: where it was asked (the thread's channel), and the issue it is
 *  about, which can be in another folder (an agent in a thread assigning an issue from elsewhere). */
export function sessionKey(a: { threadId?: Id<'messages'>; issueId?: Id<'issues'>; people: Id<'members'>[]; placeFolderId?: Id<'folders'>; issueFolderId?: Id<'folders'> }) {
  const conversation = a.threadId ? `thread:${a.threadId}` : a.issueId ? `issue:${a.issueId}` : null;
  if (!conversation) return null;
  return { conversation, audience: `${[...new Set(a.people)].sort().join(',')}|${a.placeFolderId ?? ''}|${a.issueFolderId ?? ''}` };
}

function find(ctx: MutationCtx, agentId: Id<'members'>, key: { conversation: string; audience: string }) {
  return ctx.db
    .query('agentSessions')
    .withIndex('by_agentId_and_conversation_and_audience', (q) => q.eq('agentId', agentId).eq('conversation', key.conversation).eq('audience', key.audience))
    .first();
}

/** The session a new run continues, if one matches exactly and is still fresh enough. */
export async function sessionToResume(ctx: MutationCtx, agentId: Id<'members'>, device: { key: Doc<'apiKeys'>; owner: Doc<'members'> }, key: { conversation: string; audience: string }) {
  const row = await find(ctx, agentId, key);
  if (!row || row.deviceKeyId !== device.key._id || row.ownerId !== device.owner._id) return undefined;
  if (Date.now() - row.lastRunAt > SESSION_IDLE_MS || row.turns >= SESSION_TURNS) return undefined;
  return { sessionId: row.sessionId, cwd: row.cwd };
}

/** The runner's last report names the session the run used (for a fresh run, the one it made): keep
 *  it for the next run with the same audience. The same session again is one more turn. */
export async function keepSession(ctx: MutationCtx, run: Doc<'runs'>, reported: unknown) {
  const s = reported as { id?: unknown; cwd?: unknown } | null;
  if (!run.conversation || !run.audience || !run.deviceKeyId || !s || typeof s !== 'object') return;
  if (typeof s.id !== 'string' || !SESSION_ID.test(s.id) || typeof s.cwd !== 'string' || !s.cwd || s.cwd.length > 500) return;
  const agent = await ctx.db.get('members', run.agentId);
  const device = agent && (await deviceFor(ctx, agent));
  if (!device || device.key._id !== run.deviceKeyId) return;
  const key = { conversation: run.conversation, audience: run.audience };
  const row = await find(ctx, run.agentId, key);
  const now = Date.now();
  const fields = { deviceKeyId: device.key._id, ownerId: device.owner._id, sessionId: s.id, cwd: s.cwd, lastRunAt: now };
  if (row) await ctx.db.patch('agentSessions', row._id, { ...fields, turns: row.sessionId === s.id ? row.turns + 1 : 1 });
  else await ctx.db.insert('agentSessions', { workspaceId: run.workspaceId, agentId: run.agentId, ...key, ...fields, turns: 1 });
}

/** A session heard from this recently may still be open. Two processes on one transcript would interleave, so a run
 *  never resumes it (KOB-15). */
export const RESUME_QUIET_MS = 10 * 60_000;

/** Whether a run may resume an interactive session of its agent (KOB-15): one made on this key, under this owner,
 *  not heard from in the last 10 minutes, for a run its device owner alone stands behind. Its transcript holds
 *  everything the owner did in it, so nobody else's run is handed it. */
export function mayResumeLive(
  s: Doc<'liveSessions'> | null,
  agentId: Id<'members'>,
  key: Doc<'apiKeys'>,
  people: Id<'members'>[],
): s is Doc<'liveSessions'> {
  return (
    !!s &&
    s.agentId === agentId &&
    s.keyId === key._id &&
    s.ownerId === key.createdBy &&
    people.length === 1 &&
    people[0] === key.createdBy &&
    Date.now() - s.lastSeenAt >= RESUME_QUIET_MS
  );
}

/** Whether a queued run's resume still fits when it is handed to a device: the audience it was filed under is
 *  unchanged (the same people, and the same folders for its thread and issue), and its session is still fresh,
 *  on this key, under this owner. A run that no longer fits starts fresh. */
export async function resumeStillFits(ctx: MutationCtx, run: Doc<'runs'>, key: Doc<'apiKeys'>) {
  if (!run.resume) return true;
  if (run.resume.live) {
    const s = await ctx.db.get('liveSessions', run.resume.live);
    return mayResumeLive(s, run.agentId, key, run.accountableStarterIds ?? []) && s.cliSessionId === run.resume.sessionId;
  }
  if (!run.conversation || !run.audience) return false;
  const issue = run.issueId ? await ctx.db.get('issues', run.issueId) : null;
  const root = run.threadId ? await ctx.db.get('messages', run.threadId) : null;
  const where = root ? await ctx.db.get('channels', root.channelId) : run.channelId ? await ctx.db.get('channels', run.channelId) : null;
  const now = sessionKey({ threadId: run.threadId, issueId: run.issueId, people: run.accountableStarterIds ?? [], placeFolderId: where?.folderId, issueFolderId: issue?.folderId });
  if (!now || now.conversation !== run.conversation || now.audience !== run.audience) return false;
  const row = await find(ctx, run.agentId, now);
  return (
    !!row &&
    row.deviceKeyId === key._id &&
    row.ownerId === key.createdBy &&
    row.sessionId === run.resume.sessionId &&
    Date.now() - row.lastRunAt <= SESSION_IDLE_MS &&
    row.turns < SESSION_TURNS
  );
}
