import { v } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { notify } from './notify';
import { startersOf } from './access';

type Ctx = MutationCtx | QueryCtx;
export const DAY = 86_400_000;
const USAGE_DISPLAY_MAX = 1000;
export const accessOut = v.object({
  allowed: v.boolean(),
  reason: v.optional(v.string()),
  used: v.number(),
  usageCapped: v.boolean(),
  limit: v.union(v.number(), v.null()),
  remaining: v.union(v.number(), v.null()),
  resetsAt: v.optional(v.number()),
});

const MEMO = new WeakMap<object, Map<string, Promise<unknown>>>();

/** Load something once per request: the same key in the same function call is read once. */
export function perRequest<T>(ctx: Ctx, key: string, load: () => Promise<T>): Promise<T> {
  let memo = MEMO.get(ctx.db);
  if (!memo) MEMO.set(ctx.db, (memo = new Map()));
  if (!memo.has(key)) memo.set(key, load());
  return memo.get(key) as Promise<T>;
}

/** Named agents run on their host's key. A name, createdBy or reported device
 *  string cannot establish ownership. Disconnected and malformed agents fail closed. */
export function deviceFor(ctx: Ctx, agent: Doc<'members'>) {
  return perRequest(ctx, `device:${agent._id}:${agent.removed}:${agent.agent?.keyId}:${agent.agent?.hostId}`, () => findDevice(ctx, agent));
}

async function findDevice(ctx: Ctx, agent: Doc<'members'>) {
  if (agent.kind !== 'agent' || agent.removed) return null;
  const host = agent.agent?.hostId ? await ctx.db.get('members', agent.agent.hostId) : agent;
  if (!host || host.kind !== 'agent' || host.removed || host.workspaceId !== agent.workspaceId || host.agent?.hostId) return null;
  const key = host.agent?.keyId ? await ctx.db.get('apiKeys', host.agent.keyId) : null;
  // A workspace API key is no device (KOB-144): nothing runs on it, and the owner who made it is not its device's owner.
  if (!key || key.revoked || key.scope || key.workspaceId !== agent.workspaceId || (agent.agent?.hostId && agent.agent.keyId !== key._id)) return null;
  const owner = await ctx.db.get('members', key.createdBy);
  if (!owner || owner.kind !== 'human' || owner.removed || owner.workspaceId !== agent.workspaceId) return null;
  return { key, owner };
}

export async function deviceAccess(ctx: Ctx, key: Doc<'apiKeys'>, owner: Doc<'members'>, starter: Doc<'members'>) {
  const own = starter._id === owner._id;
  const permitted = own || !!key.runSettings?.allowed.includes(starter._id);
  const override = key.runSettings?.overrides.find((o) => o.memberId === starter._id);
  const limit = own ? null : override ? override.limit : key.runSettings?.dailyLimit ?? 20;
  // The index appends _creationTime. Read only this person's rolling window,
  // bounded by the configured quota, or by the display cap for unlimited
  // people. One extra display row identifies a lower bound of 1000+.
  const rows = await ctx.db.query('runs')
    .withIndex('by_deviceKeyId_and_starterId', (q) => q.eq('deviceKeyId', key._id).eq('starterId', starter._id).gt('_creationTime', Date.now() - DAY))
    .order('desc').take(Math.max(USAGE_DISPLAY_MAX + 1, limit ?? 0));
  const used = Math.min(rows.length, USAGE_DISPLAY_MAX);
  const full = limit !== null && rows.length >= limit;
  // If a limit was reduced, enough of the newest runs must age out to get below it.
  const resetsAt = rows.length && limit !== 0 ? rows[Math.min(rows.length, limit ?? rows.length) - 1]._creationTime + DAY : undefined;
  const reason = !permitted
    ? `Runs on ${key.label} are limited to people ${owner.name} allows. Ask ${owner.name} to add you on the Agents page.`
    : full
      ? limit === 0
        ? `${owner.name} has set your run limit on ${key.label} to 0. Ask ${owner.name} to change it on the Agents page.`
        : `You have used your ${limit} ${limit === 1 ? 'run' : 'runs'} on ${key.label} in the last 24 hours; the next run becomes available ${new Date(resetsAt!).toLocaleString('en-GB', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' })} UTC. Ask ${owner.name} to change your limit on the Agents page.`
      : undefined;
  return { allowed: permitted && !full, reason, used, usageCapped: rows.length > USAGE_DISPLAY_MAX, limit, remaining: limit === null ? null : permitted ? Math.max(0, limit - rows.length) : 0, resetsAt };
}

export type RunLevel = 'chat' | 'edit';
export const CHAT_NO_FILES = "This run is chat only, so it cannot upload files from its device. Ask the device's owner for edit access.";

/** How far a person's runs of an agent reach on a device (KOB-11). The owner's always edit. Someone allowed
 *  before levels existed has no entry and keeps edit; anyone else not given a level is at chat. */
export function levelFor(key: Doc<'apiKeys'>, personId: Id<'members'>, agentId: Id<'members'>): RunLevel {
  if (personId === key.createdBy) return 'edit';
  const entry = key.runSettings?.levels?.find((l) => l.memberId === personId);
  if (!entry) return key.runSettings?.allowed.includes(personId) ? 'edit' : 'chat';
  return entry.agents?.find((a) => a.agentId === agentId)?.level ?? entry.level;
}

/** A run reaches only as far as everyone behind it may: chat if any of them is at chat. */
export function runLevelOf(key: Doc<'apiKeys'>, run: Doc<'runs'>): RunLevel {
  const people = run.accountableStarterIds ?? [run.requesterOwnerId ?? run.starterId ?? run.requestedBy];
  return people.some((id) => levelFor(key, id, run.agentId) === 'chat') ? 'chat' : 'edit';
}

/** Agents on a device may start this many runs in a rolling day unless its owner sets another number. */
export const AGENT_RUNS_DEFAULT = 30;
export const AGENT_RUNS_MAX = 1000;

/** The runs agents on a device started in the last 24 hours, against its cap. Every agent on the device
 *  counts, the owner's own too, whatever thread or issue it is in: a person's run is never counted. */
export async function agentRunsOn(ctx: Ctx, key: Doc<'apiKeys'>) {
  const limit = key.runSettings?.agentDailyLimit ?? AGENT_RUNS_DEFAULT;
  const rows = await ctx.db.query('runs')
    .withIndex('by_requesterKeyId', (q) => q.eq('requesterKeyId', key._id).gt('_creationTime', Date.now() - DAY))
    .take(limit);
  return { used: rows.length, limit };
}

/** A queued run whose agent now runs on another device (the agent was moved, or the device was set up
 *  again) starts there only under that device's own policy, for everyone behind the run. Otherwise it
 *  fails here, saying why, and its starters hear it. A run still on the device it was queued for is not
 *  checked again: its starters were checked when it was queued, and its own place in the count would
 *  refuse it. Returns whether the run was refused. */
export async function refuseMovedRun(ctx: MutationCtx, key: Doc<'apiKeys'>, run: Doc<'runs'>) {
  const refused = await movedRunRefusal(ctx, key, run);
  if (!refused) return false;
  await ctx.db.patch('runs', run._id, { status: 'failed', endedAt: Date.now(), tail: refused.tail });
  if (refused.to) await notifyRefusal(ctx, key, refused.to.owner, refused.to.person, refused.tail);
  return true;
}

/** Why refuseMovedRun refuses a run, and whom it tells, or null. It only reads, so the runner's watch
 *  asks it too and names no run the poll would refuse (kob-471). */
export async function movedRunRefusal(ctx: Ctx, key: Doc<'apiKeys'>, run: Doc<'runs'>) {
  if (run.deviceKeyId === key._id) return null;
  const owner = await ctx.db.get('members', key.createdBy);
  if (!owner || owner.kind !== 'human' || owner.removed || owner.workspaceId !== key.workspaceId) return { tail: `${key.label} has no active owner, so it cannot start this run.` };
  for (const id of run.accountableStarterIds ?? [run.starterId ?? run.requestedBy]) {
    if (id === owner._id) continue;
    const person = await ctx.db.get('members', id);
    if (!person || person.removed || person.workspaceId !== key.workspaceId) return { tail: `Someone behind this run is no longer in the workspace, so ${key.label} cannot start it.` };
    const access = await deviceAccess(ctx, key, owner, person);
    if (!access.allowed) return { tail: access.reason!, to: { owner, person } };
  }
  return null;
}

/** Called before returning a refusal, so the receipt and notification commit
 *  together. Serializable mutations also deduplicate concurrent refusals. */
export async function notifyRefusal(ctx: MutationCtx, key: Doc<'apiKeys'>, owner: Doc<'members'>, starter: Doc<'members'>, reason: string) {
  const row = await ctx.db.query('runRefusals')
    .withIndex('by_deviceKeyId_and_starterId', (q) => q.eq('deviceKeyId', key._id).eq('starterId', starter._id)).unique();
  const now = Date.now();
  if (row && now - row.notifiedAt < DAY) return;
  if (row) await ctx.db.patch('runRefusals', row._id, { notifiedAt: now });
  else await ctx.db.insert('runRefusals', { workspaceId: key.workspaceId, deviceKeyId: key._id, starterId: starter._id, notifiedAt: now });
  await notify(ctx, owner._id, { workspaceId: key.workspaceId, kind: 'run', actorId: starter._id, title: `${starter.name} could not start a run on ${key.label}`, preview: reason });
}

/** The asker and everyone they act for must still be in the workspace, including on issue-less runs. */
export async function startersLive(ctx: Ctx, run: Doc<'runs'>) {
  for (const id of startersOf(run)) {
    const member = await ctx.db.get('members', id);
    if (!member || member.removed || member.workspaceId !== run.workspaceId) return false;
  }
  return true;
}
