import { ConvexError } from 'convex/values';
import type { Infer } from 'convex/values';
import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import type { level, perms } from '../schema';
import { deviceFor } from './runPolicy';

export type Level = Infer<typeof level>;
export type Perms = Infer<typeof perms>;
export type Feature = keyof Perms;
type Ctx = QueryCtx | MutationCtx;

const RANK: Record<Level, number> = { none: 0, view: 1, comment: 2, edit: 3 };
export const FEATURES: Feature[] = ['chat', 'issues', 'docs', 'boards', 'agents'];

export const ALL_EDIT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' };
export const NONE: Perms = { chat: 'none', issues: 'none', docs: 'none', boards: 'none', agents: 'none' };
/** What a code made for a client or freelancer grants unless its creator says otherwise. */
export const GUEST_DEFAULT: Perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' };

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
  if (!user) return null;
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

export function isAdmin(m: Doc<'members'>) {
  return m.role === 'owner' || m.role === 'admin';
}

/* ------------------------------------------------------------------ agents
   An agent reaches only what every party behind it can reach as well:
   - the owner of the device it runs on (its key's owner holds the key and could call as it);
   - while it has runs queued or running, whoever started each of them (who asked, and the
     person behind an agent that asked).
   All of it is read from the database (keys, runs), never taken from the call, so an agent
   cannot shed it. A running run with no claim or update for 30 minutes no longer counts.
   Anything that cannot be resolved (no device, no owner, a starter who is gone, more runs
   than can be read) is a party that reaches nothing. */

export const STALE_RUN_MS = 30 * 60_000;
const RUNS_READ = 50;

/** A running run still counts while its runner has claimed or updated it lately. */
export function liveRun(r: Doc<'runs'>, now = Date.now()) {
  return r.status === 'queued' ? r.expiresAt > now : (r.heartbeatAt ?? r.startedAt ?? r._creationTime) > now - STALE_RUN_MS;
}

type Parties = { owner: Doc<'members'> | null; starters: (Doc<'members'> | null)[] };
const PARTIES = new WeakMap<Doc<'members'>, Promise<Parties>>();

function partiesFor(ctx: Ctx, m: Doc<'members'>): Promise<Parties> {
  let out = PARTIES.get(m);
  if (!out) {
    out = (async () => {
      const owner = (await deviceFor(ctx, m))?.owner ?? null;
      const now = Date.now();
      const q = (status: 'queued' | 'running') =>
        ctx.db.query('runs').withIndex('by_agentId_and_status', (x) => x.eq('agentId', m._id).eq('status', status)).take(RUNS_READ);
      const queued = await q('queued');
      const running = await q('running');
      // More runs than can be read: their starters are unknown, so nothing is reachable.
      if (queued.length === RUNS_READ || running.length === RUNS_READ) return { owner, starters: [null] };
      const runs = [...queued, ...running].filter((r) => liveRun(r, now));
      const starters = [];
      for (const id of new Set(runs.flatMap((r) => (r.starterId ? [r.requestedBy, r.starterId] : [r.requestedBy])))) {
        if (id === m._id) continue;
        const s = await ctx.db.get('members', id);
        starters.push(s && s.workspaceId === m.workspaceId && !s.removed ? s : null);
      }
      return { owner, starters };
    })();
    PARTIES.set(m, out);
  }
  return out;
}

/** Everyone besides the member whose access theirs is cut to: for an agent, its device owner and
 *  its active runs' starters (null: one that reaches nothing). None for a person. */
export async function partiesOf(ctx: Ctx, m: Doc<'members'>): Promise<(Doc<'members'> | null)[]> {
  if (m.kind !== 'agent') return [];
  const { owner, starters } = await partiesFor(ctx, m);
  return [owner, ...starters];
}

/** Whoever started an agent's active runs, for telling the agent why it reaches less. */
export async function runStarters(ctx: Ctx, m: Doc<'members'>) {
  return m.kind === 'agent' ? (await partiesFor(ctx, m)).starters : [];
}

/** Everything a member can do in a project (or, with no project, workspace-wide). An agent gets
 *  no more than its device owner and its runs' starters could do. */
export async function permsFor(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  let p = await ownPerms(ctx, m, projectId);
  for (const s of await partiesOf(ctx, m)) p = minPerms(p, s ? await ownPerms(ctx, s, projectId) : NONE);
  return p;
}

async function ownPerms(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
  if (m.removed) return NONE;
  // An agent never gets more than its device key allows, whatever its grants say.
  if (m.agent?.keyId) {
    const key = await ctx.db.get('apiKeys', m.agent.keyId);
    if (!key || key.revoked) return NONE;
    return minPerms(await grantedPerms(ctx, m, projectId), key.perms);
  }
  return await grantedPerms(ctx, m, projectId);
}

async function grantedPerms(ctx: Ctx, m: Doc<'members'>, projectId?: Id<'projects'>): Promise<Perms> {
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
  const rows = await ctx.db
    .query('grants')
    .withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', m._id))
    .take(500);
  if (rows.some((g) => g.projectId === undefined && FEATURES.some((f) => g.perms[f] !== 'none'))) return 'all';
  return new Set(rows.filter((g) => g.projectId).map((g) => g.projectId!));
}

export async function assertCan(ctx: Ctx, m: Doc<'members'>, projectId: Id<'projects'> | undefined, feature: Feature, need: Level) {
  const p = await permsFor(ctx, m, projectId);
  if (!atLeast(p[feature], need)) fail('forbidden', `You need ${need} access to ${feature} here`);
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

export type Place = { projectId?: Id<'projects'>; folderId?: Id<'folders'> };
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

/** Every folder in a workspace, by id, and whether there were more than could be read. */
export async function foldersOf(ctx: Ctx, workspaceId: Id<'workspaces'>) {
  const rows = await ctx.db
    .query('folders')
    .withIndex('by_workspaceId_and_projectId_and_order', (q) => q.eq('workspaceId', workspaceId))
    .take(FOLDER_LIMIT);
  return Object.assign(new Map(rows.map((f) => [f._id, f])), { truncated: rows.length === FOLDER_LIMIT });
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
    at: async (place: Place): Promise<Perms> => ((await a.open(place.folderId)) ? await a.perms(place.projectId) : NONE),
    can: async (place: Place, feature: Feature, need: Level) => atLeast((await a.at(place))[feature], need),
    /** Where a doc is: a child page is filed wherever its top page is. A page whose top page
     *  cannot be found is UNRESOLVED, which counts as restricted. `known` saves reads for a list. */
    docPlace: async (doc: Doc<'docs'>, known?: Map<string, Doc<'docs'>>): Promise<Place> => {
      let top = doc;
      for (let i = 0; top.parentId; i++) {
        const parent = i < MAX_DEPTH ? (known?.get(top.parentId) ?? (await ctx.db.get('docs', top.parentId))) : null;
        if (!parent) return { projectId: doc.projectId, folderId: UNRESOLVED };
        top = parent;
      }
      return { projectId: doc.projectId, folderId: top.folderId };
    },
    /** Whether an inbox item still points at something this member can see. */
    seesNotice: async (n: Doc<'notifications'>) => {
      if (!(await a.hidesAny())) return true;
      if (n.issueId) {
        const i = await ctx.db.get('issues', n.issueId);
        if (i && !(await a.open(i.folderId))) return false;
      }
      const channelId = n.channelId ?? (n.messageId ? (await ctx.db.get('messages', n.messageId))?.channelId : undefined);
      if (channelId) {
        const c = await ctx.db.get('channels', channelId);
        if (c && !(await a.open(c.folderId))) return false;
      }
      if (n.docId) {
        const d = await ctx.db.get('docs', n.docId);
        if (d && !(await a.open((await a.docPlace(d)).folderId))) return false;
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
  if (!(await ac.open(place.folderId))) fail('not_found', `No such ${noun}`);
  const p = await ac.perms(place.projectId);
  if (!atLeast(p[feature], need)) fail('forbidden', `You need ${need} access to ${feature} here`);
}
