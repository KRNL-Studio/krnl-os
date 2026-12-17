import { ConvexError, type Infer } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { level, perms } from '../schema';
import { deviceFor, perRequest } from './runPolicy';
import { takeVisible } from './scan';
import { isDeleted } from './threads';
import { closingText } from '../../shared/deletion';
import { heldRun } from '../../shared/runHolds';
export { heldRun };

export type Level = Infer<typeof level>;
export type Perms = Infer<typeof perms>;
export type Feature = keyof Perms;
type Ctx = QueryCtx | MutationCtx;

const RANK: Record<Level, number> = { none: 0, view: 1, comment: 2, edit: 3 };
export const FEATURES: Feature[] = ['chat', 'issues', 'docs', 'boards', 'agents'];

export const ALL_EDIT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
export const NONE: Perms = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' };
const VIEW: Perms = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'view' };
/** What a code made for a client or freelancer grants unless its creator says otherwise. */
export const GUEST_DEFAULT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' };

/** Said when an agent's OAuth connection was revoked while it was acting (mcpOAuth.agentGrantLive). */
export const REVOKED_CONNECTION = 'This connection was revoked or changed; reconnect the agent';

/** What a workspace API key's agent may do in each of its key's projects (KOB-144). It sees agents and runs and
 *  starts none: it has no device, and nobody it answers to. */
export const KEY_LEVELS: Record<'read' | 'write', Perms> = {
  read: VIEW,
  write: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' },
};
export const WORKSPACE_KEY_DECIDES = 'key: an agent on a workspace API key decides nothing an owner or admin decides. Ask a person.';
export const WORKSPACE_KEY_NO_DEVICE = 'key: a workspace API key has no device, so it runs no work';

/** The workspace API key an agent calls with (KOB-144), or null for an agent on a device or an invited key. */
export async function workspaceKeyOf(ctx: Ctx, m: Doc<'members'>) {
  if (m.kind !== 'agent' || !m.agent?.keyId) return null;
  const key = await ctx.db.get('apiKeys', m.agent.keyId);
  return key?.scope ? { ...key, scope: key.scope } : null;
}

export function fail(code: string, message: string): never {
  throw new ConvexError({ code, message });
}

export function atLeast(have: Level, need: Level) {
  return RANK[have] >= RANK[need];
}

function maxPerms(a: Perms, b: Perms): Perms {
  const out = { ...a };
  for (const f of FEATURES) if (RANK[b[f]] > RANK[out[f]]) out[f] = b[f];
  return out;
}

function minPerms(a: Perms, b: Perms): Perms {
  const out = { ...a };
  for (const f of FEATURES) if (RANK[b[f]] < RANK[out[f]]) out[f] = b[f];
  return out;
}

/** The signed-in user's row, or null if they are signed out or not yet provisioned. */
export async function currentUser(ctx: Ctx): Promise<Doc<'users'> | null> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return null;
  return await ctx.db
    .query('users')
    .withIndex('by_tokenIdentifier', (q) => q.eq('tokenIdentifier', identity.tokenIdentifier))
    .unique();
}

export async function requireUser(ctx: Ctx): Promise<Doc<'users'>> {
  const user = await currentUser(ctx);
  if (!user) fail('unauthenticated', 'Sign in first');
  return user;
}

/** The signed-in user's membership in a workspace, or null. */
export async function memberOf(ctx: Ctx, workspaceId: Id<'workspaces'>): Promise<Doc<'members'> | null> {
  const user = await currentUser(ctx);
  // An account waiting to be deleted reaches no workspace; signing in offers only to cancel (KOB-17).
  if (!user || user.deletion) return null;
  const m = await ctx.db
    .query('members')
    .withIndex('by_userId_and_workspaceId', (q) => q.eq('userId', user._id).eq('workspaceId', workspaceId))
    .unique();
  return m && !m.removed ? m : null;
}

export async function requireMember(ctx: Ctx, workspaceId: Id<'workspaces'>): Promise<Doc<'members'>> {
  const m = await memberOf(ctx, workspaceId);
  if (!m) fail('forbidden', 'You are not in this workspace');
  return m;
}

/** A workspace's people or agents, without removed ones, and without archived agents unless `archived` asks for
 *  them too. They are left out by the read itself, so however many have gone they never use up a limit. */
export function currentMembers(ctx: Ctx, workspaceId: Id<'workspaces'>, kind: 'human' | 'agent', o: { archived?: boolean } = {}) {
  return ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', kind))
    .filter((q) => (o.archived ? q.neq(q.field('removed'), true) : q.and(q.neq(q.field('removed'), true), q.eq(q.field('archivedAt'), undefined))));
}

/** The agents in a workspace that run on one device key (its own and the named agents they host), without removed ones. */
export function keyAgents(ctx: Ctx, keyId: Id<'apiKeys'>, workspaceId: Id<'workspaces'>) {
  return ctx.db
    .query('members')
    .withIndex('by_agentKeyId', (q) => q.eq('agent.keyId', keyId))
    .filter((q) => q.and(q.neq(q.field('removed'), true), q.eq(q.field('workspaceId'), workspaceId)));
}

export function isAdmin(m: Doc<'members'>) {
  return m.role === 'owner' || m.role === 'admin';
}

/* ------------------------------------------------------------------ agents
   An agent reaches only what every party behind it can reach as well:
   - the owner of the device it runs on (its key's owner holds the key and could call as it);
   - while a run someone other than that owner started is held on the device, whoever started
     it (who asked, and the person behind an agent that asked). A run's process runs as the
     owner's OS user and can read the device key, and the other runs' tokens, so this holds for
     every request made with that device's key or one of its runs' tokens, under any agent name;
   - in a call made with a run's own token, whoever started that run.
   All of it is read from the database (keys, runs), never taken from the call, so an agent
   cannot shed it. A run is held from its claim until it is let go of: by its runner, with a
   secret only the runner has, once everything the run started is gone; or by the device's
   owner, with Release on the Agents page. Going quiet does not let go of it: a runner that is
   stopped or killed leaves its run's process going, so a run whose runner is silent for 30 minutes
   loses its token but keeps its device narrowed. A run with no release secret (the owner's own,
   which narrows nothing, or one from an older kit) is let go of when it ends.
   Anything that cannot be resolved (no device, no owner, a starter who is gone, more runs
   than can be read) is a party that reaches nothing. */

export const STALE_RUN_MS = 30 * 60_000;
export const RUNS_READ = 50;

/** Whoever started a run: who asked and, when an agent asked, the person behind it. */
export function startersOf(r: Doc<'runs'>) {
  return [...new Set([r.requestedBy, ...(r.starterId ? [r.starterId] : []), ...(r.requesterOwnerId ? [r.requesterOwnerId] : []), ...(r.accountableStarterIds ?? [])])];
}

/** Whether someone other than the device's owner started a run. */
export function foreignRun(r: Doc<'runs'>, key: Doc<'apiKeys'>) {
  return (r.accountableStarterIds ?? [r.requesterOwnerId ?? r.starterId ?? r.requestedBy]).some((id) => id !== key.createdBy);
}

/** The key that still holds a run, including records from before deviceKeyId was set. */
export const releaseKeyOf = (run: Doc<'runs'>) => run.deviceKeyId ?? run.heldOn;

export async function canReleaseDevice(ctx: Ctx, me: Doc<'members'>, key: Doc<'apiKeys'>) {
  if (me.kind !== 'human' || me.workspaceId !== key.workspaceId) return false;
  if (key.createdBy === me._id) return true;
  if (!isAdmin(me)) return false;
  const owner = await ctx.db.get('members', key.createdBy);
  return !owner || owner.kind !== 'human' || owner.workspaceId !== key.workspaceId || !!owner.removed;
}

/** Every hold the signed-in owner can release, without using the foreign access cap. */
export async function deviceReleaseRuns(ctx: Ctx, keyId: Id<'apiKeys'>, limit: number) {
  const claimed = await ctx.db.query('runs').withIndex('by_deviceKeyId_and_outstandingHold', (q) => q.eq('deviceKeyId', keyId).eq('outstandingHold', true)).take(limit);
  if (claimed.length === limit) return claimed;
  const legacy = await ctx.db.query('runs').withIndex('by_heldOn_and_outstandingHold_and_deviceKeyId', (q) =>
    q.eq('heldOn', keyId).eq('outstandingHold', true).eq('deviceKeyId', undefined),
  ).take(limit - claimed.length);
  return [...claimed, ...legacy];
}

/** When the runner was last heard from about a run. */
export const heardAt = (r: Doc<'runs'>) => r.heartbeatAt ?? r.startedAt ?? r._creationTime;

/** A run whose token still works: running, held, and its runner heard from in the last 30 minutes. */
export function liveRun(r: Doc<'runs'>, now = Date.now()) {
  return r.status === 'running' && heldRun(r) && heardAt(r) > now - STALE_RUN_MS;
}

/** Only foreign held runs count towards the cap. New claims record their foreign classification
 *  in an index of their own. The compatibility reads split around the old quota starter, so even
 *  old owner runs marked held cannot fill a read. Rows from before starterId use who asked. */
export function heldRuns(ctx: Ctx, keyId: Id<'apiKeys'>) {
  return perRequest(ctx, `held:${keyId}`, async () => {
    const key = await ctx.db.get('apiKeys', keyId);
    if (!key) return null;
    const owner = key.createdBy;
    const fresh = await ctx.db.query('runs').withIndex('by_heldOn_and_foreignHold', (q) => q.eq('heldOn', keyId).eq('foreignHold', true)).take(RUNS_READ);
    if (fresh.length === RUNS_READ) return null;
    const marked = ctx.db.query('runs').withIndex('by_heldOn_and_starterId', (q) => q.eq('heldOn', keyId).eq('starterId', undefined));
    const running = ctx.db.query('runs').withIndex('by_deviceKeyId_and_status_and_starterId', (q) => q.eq('deviceKeyId', keyId).eq('status', 'running').eq('starterId', undefined));
    // Undefined sorts before member ids. The compatibility reads exclude new claims already
    // covered by foreignHold; their index ranges exclude the old owner's own runs.
    const rows = [
      fresh,
      await marked.filter((q) => q.and(q.neq(q.field('requestedBy'), owner), q.neq(q.field('foreignHold'), true))).take(RUNS_READ),
      await ctx.db.query('runs').withIndex('by_heldOn_and_starterId', (q) => q.eq('heldOn', keyId).gt('starterId', undefined).lt('starterId', owner)).filter((q) => q.neq(q.field('foreignHold'), true)).take(RUNS_READ),
      await ctx.db.query('runs').withIndex('by_heldOn_and_starterId', (q) => q.eq('heldOn', keyId).gt('starterId', owner)).filter((q) => q.neq(q.field('foreignHold'), true)).take(RUNS_READ),
      await running.filter((q) => q.and(q.neq(q.field('requestedBy'), owner), q.neq(q.field('foreignHold'), true))).take(RUNS_READ),
      await ctx.db.query('runs').withIndex('by_deviceKeyId_and_status_and_starterId', (q) => q.eq('deviceKeyId', keyId).eq('status', 'running').gt('starterId', undefined).lt('starterId', owner)).filter((q) => q.neq(q.field('foreignHold'), true)).take(RUNS_READ),
      await ctx.db.query('runs').withIndex('by_deviceKeyId_and_status_and_starterId', (q) => q.eq('deviceKeyId', keyId).eq('status', 'running').gt('starterId', owner)).filter((q) => q.neq(q.field('foreignHold'), true)).take(RUNS_READ),
    ];
    if (rows.some((r) => r.length === RUNS_READ)) return null;
    const out = new Map<Id<'runs'>, Doc<'runs'>>();
    for (const r of rows.flat()) if (heldRun(r) && foreignRun(r, key)) out.set(r._id, r);
    return out.size >= RUNS_READ ? null : [...out.values()];
  });
}

/** Owner runs still going on the device, for checking what a foreign process could read. They
 *  never count towards the hold cap or narrow access. A full read only delays foreign claims. */
export function ownerRuns(ctx: Ctx, key: Doc<'apiKeys'>) {
  return perRequest(ctx, `owner-runs:${key._id}`, async () => {
    const current = await ctx.db.query('runs').withIndex('by_deviceKeyId_and_status_and_starterId', (q) => q.eq('deviceKeyId', key._id).eq('status', 'running').eq('starterId', key.createdBy)).filter((q) => q.neq(q.field('foreignHold'), true)).take(RUNS_READ);
    const legacy = await ctx.db.query('runs').withIndex('by_deviceKeyId_and_status_and_starterId', (q) => q.eq('deviceKeyId', key._id).eq('status', 'running').eq('starterId', undefined)).filter((q) => q.and(q.eq(q.field('requestedBy'), key.createdBy), q.neq(q.field('foreignHold'), true))).take(RUNS_READ);
    return current.length + legacy.length >= RUNS_READ ? null : [...current, ...legacy];
  });
}

/** Whoever started the runs held on a device that its owner did not start (null: one that cannot be
 *  read, which reaches nothing). Empty while only the owner's own runs are going: owner ∩ owner = owner. */
export function foreignStarters(ctx: Ctx, key: Doc<'apiKeys'>) {
  return perRequest(ctx, `foreign:${key._id}`, async () => {
    const runs = await heldRuns(ctx, key._id);
    if (!runs) return [null];
    const ids = new Set(runs.filter((r) => foreignRun(r, key)).flatMap(startersOf));
    ids.delete(key.createdBy);
    const out: (Doc<'members'> | null)[] = [];
    for (const id of ids) {
      const s = await ctx.db.get('members', id);
      out.push(s && s.workspaceId === key.workspaceId && !s.removed ? s : null);
    }
    return out;
  });
}

/** History is its device owner's own, never workspace content: closed to a device's key while a run
 *  someone else started is held there (and to every run's token). */
export const HISTORY_CLOSED = 'History is closed while a run someone else started is going on this device. Try again when it ends.';

type Parties = { owner: Doc<'members'> | null; starters: (Doc<'members'> | null)[]; workspaceKey?: boolean };
// Per request, by member id: a member read again in the same request is the same party.
const SEALED = new WeakMap<object, Map<Id<'members'>, Doc<'runs'>>>();

/** In this request, this member is calling with a run's own token: it is cut to that run's starters
 *  as well, however often the member is read again. */
export function sealTo(ctx: Ctx, m: Doc<'members'>, run: Doc<'runs'>) {
  let sealed = SEALED.get(ctx.db);
  if (!sealed) SEALED.set(ctx.db, (sealed = new Map()));
  sealed.set(m._id, run);
}

/** The run whose token this member is calling with in this request, if any. */
export function sealedRun(ctx: Ctx, m: Pick<Doc<'members'>, '_id'>) {
  return SEALED.get(ctx.db)?.get(m._id) ?? null;
}

/** Every run an item this member writes may have been written in, for push (lib/sessionRoute.ts, recordedFrom): the
 *  run whose token the member is calling with, then each run someone else started that is held on the member's
 *  device, as its process can read the device key and its runs' tokens (docs/folders.md). Null when the device
 *  holds more such runs than can be read, so which wrote it cannot be told. */
export async function actingRuns(ctx: Ctx, m: Pick<Doc<'members'>, '_id' | 'kind' | 'agent'>): Promise<Doc<'runs'>[] | null> {
  const sealed = sealedRun(ctx, m);
  const mine = sealed ? [sealed] : [];
  if (m.kind !== 'agent' || !m.agent?.keyId) return mine;
  const held = await heldRuns(ctx, m.agent.keyId);
  return held && [...mine, ...held.filter((r) => r._id !== sealed?._id)];
}

function partiesFor(ctx: Ctx, m: Doc<'members'>): Promise<Parties> {
  const run = sealedRun(ctx, m);
  return perRequest(ctx, `parties:${m._id}:${m.removed}:${m.agent?.keyId}:${m.agent?.hostId}:${run?._id ?? ''}`, async () => {
    const device = await deviceFor(ctx, m);
    if (!device) return { owner: null, starters: [], workspaceKey: !!(await workspaceKeyOf(ctx, m)) };
    const starters = new Map<string, Doc<'members'> | null>();
    for (const s of await foreignStarters(ctx, device.key)) starters.set(s?._id ?? 'unknown', s);
    for (const id of run ? startersOf(run) : []) {
      if (id === device.owner._id || starters.has(id)) continue;
      const s = await ctx.db.get('members', id);
      starters.set(id, s && s.workspaceId === m.workspaceId && !s.removed ? s : null);
    }
    starters.delete(m._id);
    return { owner: device.owner, starters: [...starters.values()] };
  });
}

/** Everyone besides the member whose access theirs is cut to: for an agent, its device owner and
 *  the starters of the runs narrowing it (null: one that reaches nothing). None for a person. */
export async function partiesOf(ctx: Ctx, m: Doc<'members'>): Promise<(Doc<'members'> | null)[]> {
  if (m.kind !== 'agent') return [];
  const { owner, starters, workspaceKey } = await partiesFor(ctx, m);
  // A workspace API key's agent answers to nobody: its key's projects are all it reaches (KOB-144).
  return workspaceKey ? [] : [owner, ...starters];
}

/** Whoever started the runs narrowing an agent, for telling the agent why it reaches less. */
export async function runStarters(ctx: Ctx, m: Doc<'members'>) {
  return m.kind === 'agent' ? (await partiesFor(ctx, m)).starters : [];
}

/** The quota starter is always the requesting device's owner. Keep every person narrowing the
 *  request alongside them, instead of replacing that owner with one of the narrowing people. */
export async function starterFor(ctx: Ctx, by: Doc<'members'>) {
  if (by.kind === 'human') return by.removed ? null : { owner: by, people: [by] };
  const { owner, starters } = await partiesFor(ctx, by);
  if (!owner) return null;
  const people = new Map<Id<'members'>, Doc<'members'>>([[owner._id, owner]]);
  for (const s of starters) {
    const person = s && (s.kind === 'human' ? s : (await deviceFor(ctx, s))?.owner);
    if (!person || person.removed) return null;
    people.set(person._id, person);
  }
  return { owner, people: [...people.values()] };
}

/** Everything a member can do in a project (or, with no project, workspace-wide). An agent gets
 *  no more than its device owner and its runs' starters could do. */
export async function permsFor(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  let p = await ownPerms(ctx, m, projectId);
  for (const s of await partiesOf(ctx, m)) p = minPerms(p, s ? await ownPerms(ctx, s, projectId) : NONE);
  // A workspace waiting to be deleted is read-only for everyone (KOB-17).
  if (await closingAt(ctx, m.workspaceId)) p = minPerms(p, VIEW);
  return p;
}

/** The day a workspace whose deletion was asked for is purged (KOB-17), or null when it is not going. */
export async function closingAt(ctx: Ctx, workspaceId: Id<'workspaces'>) {
  return (await ctx.db.get('workspaces', workspaceId))?.deletion?.at ?? null;
}

/** Refuses a change to a workspace waiting to be deleted: nothing is added, changed or connected while it waits. */
export async function assertOpen(ctx: Ctx, workspaceId: Id<'workspaces'>) {
  const at = await closingAt(ctx, workspaceId);
  if (at) fail('read_only', closingText(at));
}

/** A refusal for want of access says why when the reason is a workspace waiting to be deleted. */
async function refuse(ctx: Ctx, m: Doc<'members'>, feature: Feature, need: Level): Promise<never> {
  await assertOpen(ctx, m.workspaceId);
  fail('forbidden', `You need ${need} access to ${feature} here`);
}

/** A project, unless it is gone or being deleted for good (KOB-35). One whose purge has started is closed to everyone:
 *  nothing in it is read, added to or run while it goes. */
export async function liveProject(ctx: Ctx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  return project && !project.deletingAt && !(await activeDeletion(ctx, projectId)) ? project : null;
}

/** The unfinished purge of a root, if there is one. Finished log rows do not close access. */
export function activeDeletion(ctx: Ctx, rootId: string) {
  return ctx.db.query('deletions')
    .withIndex('by_rootId_and_finishedAt', (q) => q.eq('rootId', rootId).eq('finishedAt', undefined))
    .order('desc').first();
}

/** What a member may reach in a project for good: their own grants and, for an agent, its device owner's too. Runs
 *  are not counted: they narrow an agent only while they last. Folders are checked apart (lets). For deciding who
 *  could see an issue once it has moved (KOB-52). */
export async function lastingPerms(ctx: Ctx, m: Doc<'members'>, projectId: Id<'projects'>): Promise<Perms> {
  const p = await ownPerms(ctx, m, projectId);
  if (m.kind !== 'agent' || (await workspaceKeyOf(ctx, m))) return p;
  const owner = (await deviceFor(ctx, m))?.owner;
  return owner ? minPerms(p, await ownPerms(ctx, owner, projectId)) : NONE;
}

async function ownPerms(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  if (m.removed || (projectId && !(await liveProject(ctx, projectId)))) return NONE;
  // A person whose account is waiting to be deleted can do nothing, and nor can the agents on their devices (KOB-17).
  if (m.userId && (await ctx.db.get('users', m.userId))?.deletion) return NONE;
  // An agent never gets more than its device key allows, whatever its grants say.
  if (m.agent?.keyId) {
    const key = await ctx.db.get('apiKeys', m.agent.keyId);
    if (!key || key.revoked) return NONE;
    // A workspace API key's agent reaches its key's projects and nothing else, whatever its grants say (KOB-144).
    if (key.scope) return projectId && key.scope.expiresAt > Date.now() && key.scope.projects.includes(projectId) ? KEY_LEVELS[key.scope.level] : NONE;
    return minPerms(await grantedPerms(ctx, m, projectId), key.perms);
  }
  return await grantedPerms(ctx, m, projectId);
}

export async function grantedPerms(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  if (isAdmin(m)) return ALL_EDIT;
  const wide = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', undefined))
    .unique();
  let p = wide ? wide.perms : NONE;
  if (projectId) {
    const scoped = await ctx.db
      .query('grants')
      .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', projectId))
      .unique();
    if (scoped) p = maxPerms(p, scoped.perms);
  }
  return p;
}

/** A member with no workspace-wide grant sees only the projects they were let into. */
export async function visibleProjectIds(ctx: Ctx, m: Doc<'members'>): Promise<Set<Id<'projects'>> | 'all'> {
  let out = await ownProjects(ctx, m);
  for (const s of await partiesOf(ctx, m)) {
    const theirs = s ? await ownProjects(ctx, s) : new Set<Id<'projects'>>();
    if (theirs === 'all') continue;
    out = out === 'all' ? theirs : new Set([...out].filter((x) => theirs.has(x)));
  }
  return out;
}

async function ownProjects(ctx: Ctx, m: Doc<'members'>): Promise<Set<Id<'projects'>> | 'all'> {
  if (isAdmin(m)) return 'all';
  const key = await workspaceKeyOf(ctx, m);
  if (key) return new Set(m.removed || key.revoked || key.scope.expiresAt <= Date.now() ? [] : key.scope.projects);
  const wide = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).eq('projectId', undefined))
    .unique();
  if (wide && FEATURES.some((f) => wide.perms[f] !== 'none')) return 'all';
  const { rows: scoped } = await takeVisible(
    ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id).gt('projectId', undefined)),
    500, (g) => FEATURES.some((f) => g.perms[f] !== 'none'), // a grant of nothing shows no project, as workspace-wide (kob-451)
  );
  return new Set(scoped.map((g) => g.projectId!));
}

export async function assertCan(ctx: Ctx, m: Doc<'members'>, projectId: Id<'projects'> | undefined, feature: Feature, need: Level) {
  const p = await permsFor(ctx, m, projectId);
  if (!atLeast(p[feature], need)) await refuse(ctx, m, feature, need);
}

/** Resolve the signed-in user as a member and check one permission, in one call. */
export async function actor(ctx: Ctx, workspaceId: Id<'workspaces'>, projectId: Id<'projects'> | undefined, feature: Feature, need: Level) {
  const m = await requireMember(ctx, workspaceId);
  await assertCan(ctx, m, projectId, feature, need);
  return m;
}

/* ------------------------------------------------------------------ folders
   Where something lives: its project, and the folder it is filed in. A folder with no
   `restrictedTo` lets in everyone who can see its project; one with a list lets in only
   those members (owners and admins always). A member sees into a folder only when every
   folder on the way up lets them in, so a restriction covers everything below it and a
   subfolder is never wider than its parent.

   Every read and write of a channel, issue, doc or board asks `access(ctx, m).at(place)`
   (or `permsAt`, `assertCanAt`): the project's perms, or nothing at all inside a folder
   that shuts the member out. Nothing checks folders any other way. */

export type Place = { projectId?: Id<'projects'>; folderId?: Id<'folders'>; _id?: string };
type DocLocation = Pick<Doc<'docs'>, '_id' | 'workspaceId' | 'projectId' | 'folderId' | 'parentId' | 'databaseRowId' | 'databaseTemplateId'>;
export type Audience = 'all' | Set<Id<'members'>>;

const MAX_DEPTH = 32;

/** Read at most this many folders per workspace; any beyond count as restricted. */
export const FOLDER_LIMIT = 2000;
/** Where a doc's top page could not be found. No folder has this id, so it counts as restricted. */
export const UNRESOLVED = 'unresolved' as Id<'folders'>;

/** Who a folder lets in, before project access: 'all', or the members every restriction on the way
 *  up names. A folder (or a parent) that cannot be found lets in nobody but owners and admins. */
export function audienceOf(folders: Map<Id<'folders'>, Doc<'folders'>>, folderId: Id<'folders'> | undefined): Audience {
  let out = 'all' as Audience;
  for (let id = folderId, i = 0; id; i++) {
    const f = folders.get(id);
    if (!f || i >= MAX_DEPTH) return new Set();
    if (f.restrictedTo) {
      const named: Set<Id<'members'>> = new Set(f.restrictedTo);
      out = out === 'all' ? named : new Set([...out].filter((x) => named.has(x)));
    }
    id = f.parentId;
  }
  return out;
}

export function sameAudience(a: Audience, b: Audience) {
  if (a === 'all' || b === 'all') return a === b;
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/** Some folder in both trees lets in different people in `after` than in `before`. */
export function audienceChanges(before: Map<Id<'folders'>, Doc<'folders'>>, after: Map<Id<'folders'>, Doc<'folders'>>) {
  for (const id of after.keys()) if (before.has(id) && !sameAudience(audienceOf(before, id), audienceOf(after, id))) return true;
  return false;
}

/** Whether a folder lets this member in, by its lists alone (no runs, no project access). */
export function letsIn(folders: Map<Id<'folders'>, Doc<'folders'>>, folderId: Id<'folders'> | undefined, m: Doc<'members'>) {
  if (!folderId || isAdmin(m)) return true;
  const who = audienceOf(folders, folderId);
  return who === 'all' || who.has(m._id);
}

/** Whether a folder's lists let a member in, and for an agent its device owner too (no device or
 *  owner: not let in). Runs are not counted: this is for handing an agent work. */
export async function lets(ctx: Ctx, folders: Map<Id<'folders'>, Doc<'folders'>>, folderId: Id<'folders'> | undefined, m: Doc<'members'>) {
  if (!folderId) return true;
  if (!letsIn(folders, folderId, m)) return false;
  if (m.kind !== 'agent') return true;
  const owner = (await deviceFor(ctx, m))?.owner;
  return !!owner && letsIn(folders, folderId, owner);
}

/** Whether a member could see a place on their own: its folders' lists and their project access, with
 *  no runs counted. For handing an agent work. `feature` defaults to any access to the project. */
export async function seesOwn(ctx: Ctx, folders: Map<Id<'folders'>, Doc<'folders'>>, m: Doc<'members'>, place: Place, feature?: Feature) {
  if (m.removed || !letsIn(folders, place.folderId, m)) return false;
  const p = await ownPerms(ctx, m, place.projectId);
  return feature ? atLeast(p[feature], 'view') : FEATURES.some((f) => p[f] !== 'none');
}

/** Every folder in a workspace, by id, and whether there were more than could be read. Read once per request. */
export function foldersOf(ctx: Ctx, workspaceId: Id<'workspaces'>) {
  return perRequest(ctx, `folders:${workspaceId}`, async () => {
    const rows = await ctx.db
      .query('folders')
      .withIndex('by_workspaceId_and_projectId_and_order', (q) => q.eq('workspaceId', workspaceId))
      .take(FOLDER_LIMIT);
    return Object.assign(new Map(rows.map((f) => [f._id, f])), { truncated: rows.length === FOLDER_LIMIT });
  });
}

/** `now` lets in someone `was` did not. */
export function wider(was: Audience, now: Audience) {
  if (now === 'all') return was !== 'all';
  return was !== 'all' && [...now].some((x) => !was.has(x));
}

/** Moving something from one folder to another shows it to someone who could not see it before. */
export function widens(folders: Map<Id<'folders'>, Doc<'folders'>>, from: Id<'folders'> | undefined, to: Id<'folders'> | undefined) {
  return wider(audienceOf(folders, from), audienceOf(folders, to));
}

/** "Marketing / Campaigns": a folder's name with its parents'. */
export function folderPath(folders: Map<Id<'folders'>, Doc<'folders'>>, folderId: Id<'folders'> | undefined) {
  const names: string[] = [];
  let f = folderId ? folders.get(folderId) : undefined;
  for (let i = 0; f && i < MAX_DEPTH; i++) {
    names.unshift(f.name);
    f = f.parentId ? folders.get(f.parentId) : undefined;
  }
  return names.join(' / ') || undefined;
}

/** What one member may reach, for the length of one request: each project's perms and the
 *  workspace's folders are read once, however many things are checked. */
export function access(ctx: Ctx, m: Doc<'members'>) {
  const perms = new Map<string, Promise<Perms>>();
  // The issues and channels runs come from, each read once however many runs name it.
  const sources = new Map<string, Promise<Doc<'issues'> | Doc<'channels'> | null>>();
  /** A run's issue or channel: undefined when it names none, null when it has gone. */
  const source = (run: Doc<'runs'>, kind: 'issue' | 'channel') => {
    const id = kind === 'issue' ? run.issueId : run.channelId;
    if (!id) return Promise.resolve(undefined);
    let got = sources.get(id);
    if (!got) sources.set(id, (got = kind === 'issue' ? ctx.db.get('issues', run.issueId!) : ctx.db.get('channels', run.channelId!)));
    return got;
  };
  let folders: ReturnType<typeof foldersOf> | null = null;
  let closed: Promise<{ all: boolean; ids: Set<Id<'folders'>> }> | null = null;
  const a = {
    me: m,
    perms: (projectId?: Id<'projects'>) => {
      const k = projectId ?? '';
      if (!perms.has(k)) perms.set(k, permsFor(ctx, m, projectId));
      return perms.get(k)!;
    },
    /** Every folder in the workspace, by id. */
    folders: () => (folders ??= foldersOf(ctx, m.workspaceId)),
    /** The folders that shut this member out (or, in a run, its starter), with everything below
     *  them. `all` when every one of them is an owner or admin, and no folder is closed. */
    closed: () =>
      (closed ??= (async () => {
        const ids = new Set<Id<'folders'>>();
        const parties = [m, ...(await partiesOf(ctx, m))];
        if (parties.every((x) => x && isAdmin(x) && !x.removed)) return { all: true, ids };
        const all = await a.folders();
        for (const f of all.values()) if (parties.some((x) => !x || !letsIn(all, f._id, x))) ids.add(f._id);
        return { all: false, ids };
      })()),
    /** Whether anything at all could be hidden from this member, so lists can skip the checks when not. */
    hidesAny: async () => {
      const c = await a.closed();
      return !c.all && (c.ids.size > 0 || (await a.folders()).truncated);
    },
    /** Whether a folder (none: the project itself) lets this member in. One that cannot be found does not. */
    open: async (folderId?: Id<'folders'>) => {
      if (!folderId) return true;
      const c = await a.closed();
      if (c.all) return true;
      return (await a.folders()).has(folderId) && !c.ids.has(folderId);
    },
    /** The perms for one thing where it is filed: none at all inside a folder that shuts them out. */
    at: async (place: Place): Promise<Perms> =>
      (await a.open(place.folderId)) && !(place._id && await activeDeletion(ctx, place._id)) ? await a.perms(place.projectId) : NONE,
    can: async (place: Place, feature: Feature, need: Level) => atLeast((await a.at(place))[feature], need),
    docPlace: (doc: DocLocation, known?: Map<string, Doc<'docs'>>) => docPlace(ctx, doc, known),
    /** docPlace for a list: a page that cannot be placed (its database page is gone) is restricted,
     *  so the list skips it, while a direct read still fails with not_found. */
    listPlace: async (doc: DocLocation, known?: Map<string, Doc<'docs'>>): Promise<Place> => {
      try {
        return await a.docPlace(doc, known);
      } catch {
        return { projectId: doc.projectId, folderId: UNRESOLVED, _id: doc._id };
      }
    },
    /** Whether a run's source is still there and in a folder this member can open. A run whose issue or
     *  channel has been deleted fails closed for anyone a folder could shut out: owners and admins are never
     *  shut out of a folder, so they keep seeing (and stopping) such runs. */
    runFoldersOpen: async (run: Doc<'runs'>) => {
      if ((await a.closed()).all) return true;
      for (const kind of ['issue', 'channel'] as const) {
        const from = await source(run, kind);
        if (from === null || (from && !(await a.open(from.folderId)))) return false;
      }
      return true;
    },
    /** Whether this member may see a run: agents access to its project and to the projects its issue and channel
     *  are in (a run asked for from a channel names no project of its own), its sources open to them, and its issue
     *  and channel theirs to see. The browser and the agent API both ask this, so they cannot disagree. */
    runVisible: async (run: Doc<'runs'>) => {
      const chain = await runLineage(ctx, run);
      if (!chain) return false;
      for (const part of chain) if (!(await a.runSourceVisible(part))) return false;
      return true;
    },
    runSourceVisible: async (run: Doc<'runs'>) => {
      if (run.projectId && !(await a.can({ projectId: run.projectId }, 'agents', 'view'))) return false; // settles most
      const [issue, channel] = [await source(run, 'issue'), await source(run, 'channel')];
      if (issue && !(await a.can(issue, 'issues', 'view'))) return false; // its prompt quotes the issue (kob-513)
      if (channel && !(await a.can(channel, 'chat', 'view'))) return false; // and the message that asked (kob-490)
      const projects = new Set([run.projectId, issue?.projectId, channel?.projectId].filter((p) => p !== undefined));
      for (const projectId of projects.size ? projects : [undefined])
        if (!(await a.can({ projectId }, 'agents', 'view'))) return false;
      return await a.runFoldersOpen(run);
    },
    /** Whether an inbox item still points at something this member can see now: each thing it names, in its
     *  own feature and folder. A thing that cannot be found fails closed. */
    seesNotice: async (n: Doc<'notifications'>) => {
      for (const id of n.issueId ? [n.issueId, ...(n.issueIds ?? [])] : (n.issueIds ?? [])) {
        const i = await ctx.db.get('issues', id);
        if (!i || !(await a.can(i, 'issues', 'view'))) return false;
      }
      let channelId = n.channelId;
      // A deleted message takes its inbox items with it: their previews quote it.
      if (n.messageId) {
        const m = await ctx.db.get('messages', n.messageId);
        if (!m || isDeleted(m)) return false;
        channelId ??= m.channelId;
      }
      if (channelId) {
        const c = await ctx.db.get('channels', channelId);
        if (!c || c.archivedAt || !(await a.can(c, 'chat', 'view')))
          return false;
      }
      if (n.docId) {
        const d = await ctx.db.get('docs', n.docId);
        const place = d ? await a.docPlace(d).catch(() => null) : null;
        if (!place || !(await a.can(place, 'docs', 'view'))) return false;
      }
      if (n.runId) {
        const r = await ctx.db.get('runs', n.runId);
        if (!r || !(await a.runVisible(r))) return false;
      }
      if (n.boardId) {
        const b = await ctx.db.get('boards', n.boardId);
        if (!b || b.archived || !(await a.can(b, 'boards', 'view'))) return false;
      }
      return true;
    },
  };
  return a;
}
export type Access = ReturnType<typeof access>;

export async function permsAt(ctx: Ctx, m: Doc<'members'>, place: Place) {
  return await access(ctx, m).at(place);
}

/** assertCan for one thing where it is filed. Inside a folder that shuts them out, it is not there at all. */
export async function assertCanAt(ctx: Ctx, m: Doc<'members'>, place: Place, feature: Feature, need: Level, noun = 'item') {
  const ac = access(ctx, m);
  if (!(await ac.open(place.folderId)) || (place._id && await activeDeletion(ctx, place._id))) fail('not_found', `No such ${noun}`);
  const p = await ac.perms(place.projectId);
  if (!atLeast(p[feature], need)) await refuse(ctx, m, feature, need);
}

/** Delete every grant a member holds, a batch at a time, so no access outlives the membership it came with. */
export async function clearGrants(ctx: MutationCtx, memberId: Id<'members'>) {
  for (;;) {
    const rows = await ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', memberId)).take(200);
    if (!rows.length) return;
    for (const g of rows) await ctx.db.delete('grants', g._id);
  }
}

/** Where a doc is filed, including the database or top page it belongs to. */
export async function docPlace(ctx: Ctx, doc: DocLocation, known?: Map<string, Doc<'docs'>>): Promise<Place> {
  let top = doc;
  let rootId: string = doc._id;
  for (let i = 0; top.parentId; i++) {
    const parent = i < MAX_DEPTH ? (known?.get(top.parentId) ?? (await ctx.db.get('docs', top.parentId))) : null;
    if (!parent) return { projectId: doc.projectId, folderId: UNRESOLVED, _id: rootId };
    if (await activeDeletion(ctx, parent._id)) rootId = parent._id;
    top = parent;
  }
  if (top.databaseTemplateId) {
    const template = await ctx.db.get('databaseTemplates', top.databaseTemplateId);
    const database = template ? await ctx.db.get('databases', template.databaseId) : null;
    if (!template || template.pageId !== top._id || !database || database.archived || database.workspaceId !== doc.workspaceId)
      fail('not_found', 'No such template page');
    return { projectId: database.projectId, folderId: database.folderId, _id: database._id };
  }
  if (top.databaseRowId) {
    const row = await ctx.db.get('databaseRows', top.databaseRowId);
    const database = row ? await ctx.db.get('databases', row.databaseId) : null;
    if (
      !row ||
      row.archived ||
      row.pageId !== top._id ||
      !database ||
      database.archived ||
      database.workspaceId !== doc.workspaceId
    )
      fail('not_found', 'No such row page');
    return { projectId: database.projectId, folderId: database.folderId, _id: database._id };
  }
  return { projectId: doc.projectId, folderId: top.folderId, _id: rootId };
}

/** A hand-off carries the access restrictions of every run it came from, including older rows. */
export async function runLineage(ctx: Ctx, run: Doc<'runs'>) {
  const chain = [run];
  while (run.parentRunId) {
    const parent = await ctx.db.get('runs', run.parentRunId);
    if (!parent || parent.workspaceId !== run.workspaceId || chain.length === 4) return null;
    chain.push(parent);
    run = parent;
  }
  return chain;
}

// A runner sees up to 200 named agents for each configured host, in both poll and watch.
export function namedRunnerAgents(ctx: Ctx, key: Doc<'apiKeys'>, host: Doc<'members'>) {
  return ctx.db.query('members').withIndex('by_workspaceId_and_agentKeyId_and_hostId', (q) => q.eq('workspaceId', host.workspaceId).eq('agent.keyId', key._id).eq('agent.hostId', host._id))
    .filter((q) => q.and(q.neq(q.field('removed'), true), q.eq(q.field('archivedAt'), undefined)))
    .take(200);
}
