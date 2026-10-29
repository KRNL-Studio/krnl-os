/* Dev mode (docs/devmode.md): a pencil on the apps a project builds. A team member points at an
   element, says what is wrong, and it becomes an issue with the element, screenshots and what led up
   to it, where agents already work.

   Who may do what:
   - Sites are managed by workspace owners and admins.
   - A browser connects to one site as one member, from a KRNL OS popup the member approves. The
     token lives in the KRNL OS frame the page embeds (src/devmode/embed/frame.ts), never in the app's
     own scripts, and works only from the origin it was approved on.
   - Every call from the frame checks the member's access again, as it stands now: filing needs
     issues edit where the site files; seeing pins needs issues view, and folder access applies.
   - A pass for the app's own dev mode (test identities, scenarios, the access check) goes to a
     connected member who can edit issues where the site files, for the origin they connected on.
     http.ts signs it (lib/devmodePass.ts). */
import { v } from 'convex/values';
import { RateLimiter, MINUTE } from '@convex-dev/rate-limiter';
import { components } from './_generated/api';
import { internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { pinEvidence, pinPage, pinTarget } from './schema';
import { access, atLeast, fail, isAdmin, liveProject, memberOf, requireMember } from './lib/access';
import { visibleFolder } from './folders';
import { deciderFor } from './deleteForever';
import { createIssue } from './issues';
import { newSecret, sha256 } from './keys';
import { takeVisible } from './lib/scan';
import { claimsOf } from './lib/media';
import { devmodeKeys } from './lib/devmodePass';
import { mintUploadUrl } from '../server/engine/runtime';
import {
  CONNECTION_DAYS,
  type PinEvidence,
  type PinPage,
  type PinTarget,
  ORIGINS_MAX,
  PIN_LABEL,
  SHOT_MAX_BYTES,
  SHOT_TYPES,
  cleanOrigin,
  cleanPin,
  cleanUrl,
  clip,
  browserOf,
  elementLabel,
  pinIssue,
} from './lib/devmode';

type Ctx = QueryCtx | MutationCtx;

const limiter = new RateLimiter(components.rateLimiter, {
  devmodeFile: { kind: 'token bucket', rate: 30, period: MINUTE, capacity: 30 },
  devmodeConnect: { kind: 'token bucket', rate: 10, period: MINUTE, capacity: 10 },
  devmodePass: { kind: 'token bucket', rate: 30, period: MINUTE, capacity: 30 },
});

const PINS_ON_PAGE = 100;
const CONNECTIONS_PER_SITE = 20;

/** Where a site files its pins. */
const placeOf = (site: Pick<Doc<'sites'>, 'projectId' | 'folderId'>) => ({
  projectId: site.projectId,
  folderId: site.folderId,
});

// ------------------------------------------------------------------ sites (signed in to KRNL OS)

const siteOut = v.object({
  _id: v.id('sites'),
  name: v.string(),
  origins: v.array(v.string()),
  folderId: v.optional(v.id('folders')),
  assigneeId: v.optional(v.id('members')),
  priority: v.optional(v.number()),
});

/** A project's sites, for anyone who can see its issues. `canManage` says whether this member may change them. */
export const sites = query({
  args: { projectId: v.id('projects') },
  returns: v.object({ sites: v.array(siteOut), canManage: v.boolean() }),
  handler: async (ctx, { projectId }) => await sitesFor(ctx, projectId),
});

/** A project's sites: the browser's, or an agent's with `as` (KOB-138), which may manage them when its device's owner
 *  may, outside a run. */
export async function sitesFor(ctx: QueryCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const project = await ctx.db.get('projects', projectId);
  const me = project && (as ?? (await memberOf(ctx, project.workspaceId)));
  if (!project || !me || project.workspaceId !== me.workspaceId || !atLeast((await access(ctx, me).perms(projectId)).issues, 'view'))
    return { sites: [], canManage: false };
  const { rows } = await takeVisible(
    ctx.db.query('sites').withIndex('by_projectId', (q) => q.eq('projectId', projectId)),
    50,
    (s) => !s.archived,
  );
  const out = rows.map((s) => ({
    _id: s._id,
    name: s.name,
    origins: s.origins,
    folderId: s.folderId,
    assigneeId: s.assigneeId,
    priority: s.priority,
  }));
  const decider = as ? await deciderFor(ctx, as, 'decide').catch(() => null) : me;
  return { sites: out, canManage: !!decider && isAdmin(decider) };
}

/** Whether this server can sign dev mode passes (ATLAS_DEVMODE_KEYS). The key set is public anyway
 *  (/.well-known/devmode-jwks.json), so anyone may ask. The Dev mode page says so when it cannot. */
export const signing = query({
  args: {},
  returns: v.boolean(),
  handler: async () => {
    const keys = await devmodeKeys().catch(() => null);
    return !!keys?.jwks.keys.length;
  },
});

async function manager(ctx: MutationCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const project = await liveProject(ctx, projectId);
  if (!project || (as && project.workspaceId !== as.workspaceId)) fail('not_found', 'No such project');
  const me = as ?? (await requireMember(ctx, project.workspaceId));
  // Managing sites is an owner's or admin's decision: an agent makes it as its device's owner, never in a run (KOB-138).
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can manage dev mode sites');
  return { project, me };
}

export type SiteArgs = {
  projectId: Id<'projects'>;
  siteId?: Id<'sites'>;
  name: string;
  origins: string[];
  folderId?: Id<'folders'>;
  assigneeId?: Id<'members'>;
  priority?: number;
};

/** Add or change a site. Origins are exact (scheme, host and port); http only on this machine. */
export const saveSite = mutation({
  args: {
    projectId: v.id('projects'),
    siteId: v.optional(v.id('sites')),
    name: v.string(),
    origins: v.array(v.string()),
    folderId: v.optional(v.id('folders')),
    assigneeId: v.optional(v.id('members')),
    priority: v.optional(v.number()),
  },
  returns: v.id('sites'),
  handler: async (ctx, a) => await saveSiteFor(ctx, a),
});

/** Add or change a site: the browser, and agents over the API with `as` (KOB-138). */
export async function saveSiteFor(ctx: MutationCtx, a: SiteArgs, as?: Doc<'members'>) {
  const { project, me } = await manager(ctx, a.projectId, as);
  if (a.priority !== undefined && !(Number.isInteger(a.priority) && a.priority >= 0 && a.priority <= 4))
    fail('bad_request', 'Priority must be a whole number from 0 (none) to 4 (low)');
  const name = clip(a.name.trim(), 80);
  if (!name) fail('bad_request', 'Give the site a name');
  const origins: string[] = [];
  for (const raw of a.origins) {
    if (!raw.trim()) continue;
    const origin = cleanOrigin(raw);
    if (!origin)
      fail(
        'bad_request',
        `${clip(raw, 100)} is not an origin. Use https://host, or http://localhost:port on this machine.`,
      );
    if (!origins.includes(origin)) origins.push(origin);
  }
  if (!origins.length) fail('bad_request', 'Add the address the site runs at');
  if (origins.length > ORIGINS_MAX) fail('bad_request', `A site can have at most ${ORIGINS_MAX} addresses`);
  // One address belongs to one site in a project, so its pins have one home.
  const { rows: others } = await takeVisible(
    ctx.db.query('sites').withIndex('by_projectId', (q) => q.eq('projectId', project._id)),
    50,
    (s) => !s.archived && s._id !== a.siteId,
  );
  for (const o of others) {
    const taken = origins.find((x) => o.origins.includes(x));
    if (taken) fail('bad_request', `${taken} is already on ${o.name}`);
  }
  if (a.folderId) await visibleFolder(access(ctx, me), a.folderId, project._id);
  if (
    a.assigneeId &&
    !(await assignee(ctx, project.workspaceId, { projectId: project._id, folderId: a.folderId }, a.assigneeId))
  )
    fail('bad_request', 'That person or agent cannot see issues where this site files them');
  // None is the absence of a priority, as on an issue that never had one set.
  const fields = { name, origins, folderId: a.folderId, assigneeId: a.assigneeId, priority: a.priority || undefined };
  if (!a.siteId)
    return await ctx.db.insert('sites', {
      workspaceId: project.workspaceId,
      projectId: project._id,
      createdBy: me._id,
      ...fields,
    });
  const site = await ctx.db.get('sites', a.siteId);
  if (!site || site.projectId !== project._id || site.archived) fail('not_found', 'No such site');
  await ctx.db.patch('sites', site._id, fields);
  return site._id;
}

/** Removing a site stops dev mode on it at once: its frame stops loading and every connection fails. */
export const archiveSite = mutation({
  args: { siteId: v.id('sites') },
  returns: v.null(),
  handler: async (ctx, { siteId }) => {
    const site = await ctx.db.get('sites', siteId);
    if (!site) fail('not_found', 'No such site');
    await archiveSiteFor(ctx, site);
    return null;
  },
});

/** Remove a site: the browser, and agents over the API with `as` (KOB-138). */
export async function archiveSiteFor(ctx: MutationCtx, site: Doc<'sites'>, as?: Doc<'members'>) {
  await manager(ctx, site.projectId, as);
  await ctx.db.patch('sites', site._id, { archived: true });
}

/** A member a pin can be given to: in the workspace, not archived, and able to see issues where the site files them.
 *  A site whose assignee has since gone files its pins unassigned. */
async function assignee(
  ctx: Ctx,
  workspaceId: Id<'workspaces'>,
  place: { projectId: Id<'projects'>; folderId?: Id<'folders'> },
  id: Id<'members'>,
) {
  const m = await ctx.db.get('members', id);
  if (!m || m.removed || m.archivedAt || m.workspaceId !== workspaceId) return null;
  return (await access(ctx, m).can(place, 'issues', 'view')) ? m : null;
}

// ------------------------------------------------------------------ connecting a browser

/** What the approval popup shows: the site and whether this member could pin on it. */
export const connectInfo = query({
  args: { siteId: v.string(), origin: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      siteId: v.id('sites'),
      site: v.string(),
      project: v.string(),
      origin: v.string(),
      allowed: v.boolean(),
      member: v.string(),
    }),
  ),
  handler: async (ctx, a) => {
    const siteId = ctx.db.normalizeId('sites', a.siteId);
    const site = siteId && (await ctx.db.get('sites', siteId));
    const origin = cleanOrigin(a.origin);
    if (!site || site.archived || !origin || !site.origins.includes(origin)) return null;
    const me = await memberOf(ctx, site.workspaceId);
    const project = await ctx.db.get('projects', site.projectId);
    if (!me || !project) return null;
    const allowed = await access(ctx, me).can(placeOf(site), 'issues', 'edit');
    return { siteId: site._id, site: site.name, project: project.name, origin, allowed, member: me.name };
  },
});

/** Approves one browser to pin on one site from one origin, and returns its token once. */
export const connect = mutation({
  args: { siteId: v.id('sites'), origin: v.string() },
  returns: v.string(),
  handler: async (ctx, a) => {
    const site = await ctx.db.get('sites', a.siteId);
    const origin = cleanOrigin(a.origin);
    if (!site || site.archived || !origin || !site.origins.includes(origin))
      fail('not_found', 'Dev mode is not set up for that address');
    const me = await requireMember(ctx, site.workspaceId);
    if (!(await access(ctx, me).can(placeOf(site), 'issues', 'edit')))
      fail('forbidden', 'You need edit access to issues where this site files them');
    const { ok } = await limiter.limit(ctx, 'devmodeConnect', { key: me._id });
    if (!ok) fail('rate_limited', 'Too many connections. Wait a minute and try again.');
    // A member's oldest live connections to the site make way for the new one.
    const { rows: live } = await takeVisible(
      ctx.db
        .query('siteConnections')
        .withIndex('by_siteId_and_memberId', (q) => q.eq('siteId', site._id).eq('memberId', me._id)),
      CONNECTIONS_PER_SITE * 2,
      (c) => !c.revokedAt && c.expiresAt > Date.now(),
      500,
    );
    for (const old of live.slice(0, Math.max(0, live.length - CONNECTIONS_PER_SITE + 1)))
      await ctx.db.patch('siteConnections', old._id, { revokedAt: Date.now() });
    const token = newSecret('krnl_dev_');
    await ctx.db.insert('siteConnections', {
      workspaceId: site.workspaceId,
      siteId: site._id,
      memberId: me._id,
      origin,
      tokenHash: await sha256(token),
      expiresAt: Date.now() + CONNECTION_DAYS * 24 * 60 * 60_000,
    });
    return token;
  },
});

// ------------------------------------------------------------------ the frame's calls (token, not session)

/** The site a frame is for, so the server can set who may embed it. Public: it names only origins. */
export const frameSite = internalQuery({
  args: { siteId: v.string() },
  returns: v.union(v.null(), v.object({ id: v.id('sites'), name: v.string(), origins: v.array(v.string()) })),
  handler: async (ctx, a) => {
    const siteId = ctx.db.normalizeId('sites', a.siteId);
    const site = siteId && (await ctx.db.get('sites', siteId));
    return site && !site.archived ? { id: site._id, name: site.name, origins: site.origins } : null;
  },
});

/** The member and site behind a frame's token, checked again on every call. Null: sign in again. */
async function caller(ctx: Ctx, tokenHash: string, origin: string, need: 'view' | 'edit') {
  const c = await ctx.db
    .query('siteConnections')
    .withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash))
    .unique();
  if (!c || c.revokedAt || c.expiresAt <= Date.now() || c.origin !== origin) return null;
  const site = await ctx.db.get('sites', c.siteId);
  const me = await ctx.db.get('members', c.memberId);
  if (!site || site.archived || !site.origins.includes(origin) || !me || me.removed) return null;
  if (!(await access(ctx, me).can(placeOf(site), 'issues', need))) return null;
  return { connection: c, site, me };
}

const SIGNED_OUT = { error: { code: 'unauthorized', message: 'Connect dev mode again' } } as const;
const CANNOT_FILE = { error: { code: 'forbidden', message: 'You can see pins here but not add them' } } as const;
const CANNOT_TEST = { error: { code: 'forbidden', message: 'You can see pins here but not test as other accounts' } } as const;

/** Reads: who is connected, and the pins on one page. */
export const frameRead = internalQuery({
  args: { tokenHash: v.string(), origin: v.string(), action: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, a) => {
    const who = await caller(ctx, a.tokenHash, a.origin, 'view');
    if (!who) return SIGNED_OUT;
    const { site, me } = who;
    const project = await ctx.db.get('projects', site.projectId);
    if (!project) return SIGNED_OUT;
    if (a.action === 'hello') {
      const user = me.userId ? await ctx.db.get('users', me.userId) : null;
      return {
        result: {
          me: { name: me.name, avatarUrl: user?.avatarUrl },
          site: { name: site.name },
          project: { name: project.name, key: project.key },
          canFile: await access(ctx, me).can(placeOf(site), 'issues', 'edit'),
          issues: `/w/${site.workspaceId}/p/${site.projectId}/issues`,
        },
      };
    }
    if (a.action === 'pins') {
      const route = typeof a.args?.route === 'string' ? clip(a.args.route, 300) : '';
      const ac = access(ctx, me);
      const issues = new Map<Id<'issues'>, Doc<'issues'> | null>();
      const issueOf = async (id: Id<'issues'>) => {
        if (!issues.has(id)) issues.set(id, await ctx.db.get('issues', id));
        return issues.get(id) ?? null;
      };
      const { rows } = await takeVisible(
        ctx.db
          .query('pins')
          .withIndex('by_siteId_and_route', (q) => q.eq('siteId', site._id).eq('route', route))
          .order('desc'),
        PINS_ON_PAGE,
        async (p) => {
          const issue = await issueOf(p.issueId);
          return !!issue && issue.status !== 'canceled' && (await ac.can(issue, 'issues', 'view'));
        },
        PINS_ON_PAGE * 5,
      );
      const out = [];
      for (const p of rows) {
        const issue = await issueOf(p.issueId);
        if (!issue) continue;
        const by = await ctx.db.get('members', p.createdBy);
        out.push({
          id: p._id,
          issueId: issue._id,
          key: `${project.key}-${issue.number}`,
          title: issue.title,
          status:
            issue.status === 'done'
              ? 'done'
              : issue.status === 'in_progress' || issue.status === 'in_review'
                ? 'working'
                : 'open',
          target: p.target,
          by: by?.name ?? 'Someone',
        });
      }
      return { result: out };
    }
    return { error: { code: 'bad_request', message: 'Unknown action' } };
  },
});

/** Who a pass is for: the connected member, the site and the exact origin the browser was approved
 *  on, which becomes the pass's audience. http.ts signs it; nothing here holds a key. */
export const framePass = internalMutation({
  args: { tokenHash: v.string(), origin: v.string() },
  returns: v.any(),
  handler: async (ctx, a) => {
    const who = await caller(ctx, a.tokenHash, a.origin, 'view');
    if (!who) return SIGNED_OUT;
    const { connection, site, me } = who;
    // Signing in as test accounts and running scenarios change the app's data: the same edit access as filing.
    if (!(await access(ctx, me).can(placeOf(site), 'issues', 'edit'))) return CANNOT_TEST;
    const { ok, retryAfter } = await limiter.limit(ctx, 'devmodePass', { key: me._id });
    if (!ok) return { error: { code: 'rate_limited', message: 'Too many passes in a minute. Wait a moment.' }, retryAfter };
    await ctx.db.patch('siteConnections', connection._id, { lastUsedAt: Date.now() });
    return { result: { member: me._id, site: site._id, origin: connection.origin } };
  },
});

/** A pin as the overlay sends it (src/devmode/embed/overlay.ts). */
type NewPin = {
  title?: string;
  note: string;
  url: string;
  target: PinTarget;
  page: PinPage;
  evidence: PinEvidence;
  build?: string;
  shots: { storageId: Id<'_storage'>; role: 'page' | 'element' }[];
};

/** Writes: an upload link for a screenshot, filing a pin, and signing this browser out. */
export const frameWrite = internalMutation({
  args: { tokenHash: v.string(), origin: v.string(), action: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, a) => {
    if (a.action === 'disconnect') {
      const c = await ctx.db
        .query('siteConnections')
        .withIndex('by_tokenHash', (q) => q.eq('tokenHash', a.tokenHash))
        .unique();
      if (c && !c.revokedAt) await ctx.db.patch('siteConnections', c._id, { revokedAt: Date.now() });
      return { result: null };
    }
    const who = await caller(ctx, a.tokenHash, a.origin, 'edit');
    if (!who) return (await caller(ctx, a.tokenHash, a.origin, 'view')) ? CANNOT_FILE : SIGNED_OUT;
    const { connection, site, me } = who;
    await ctx.db.patch('siteConnections', connection._id, { lastUsedAt: Date.now() });
    if (a.action === 'upload') {
      // Bound to this site and member, and single use (server/files.ts, handleUpload).
      return { result: await mintUploadUrl({ target: site._id, owner: me._id, workspace: site.workspaceId }) };
    }
    if (a.action === 'file') {
      const { ok, retryAfter } = await limiter.limit(ctx, 'devmodeFile', { key: me._id });
      if (!ok)
        return { error: { code: 'rate_limited', message: 'Too many pins in a minute. Wait a moment.' }, retryAfter };
      return { result: await file(ctx, site, me, a.origin, a.args) };
    }
    return { error: { code: 'bad_request', message: 'Unknown action' } };
  },
});

/** One pin: a new issue where the site files, the pin itself, and its screenshots, in one transaction. */
async function file(ctx: MutationCtx, site: Doc<'sites'>, me: Doc<'members'>, origin: string, raw: unknown) {
  const input = parsePin(raw);
  const note = input.note.trim();
  if (!note) fail('bad_request', 'Say what is wrong');
  const url = cleanUrl(input.url, origin);
  if (!url) fail('bad_request', 'The pin is not on this site');
  const route = clip(new URL(url).pathname, 300);
  const pin = cleanPin(input);
  if (input.shots.length > 2) fail('bad_request', 'At most two screenshots a pin');
  const shots = [];
  for (const s of input.shots) shots.push({ ...s, meta: await shotFor(ctx, site, me, s.storageId) });
  const { title, description } = pinIssue(
    { title: input.title, note },
    { url, route, target: pin.target, page: pin.page, build: pin.build },
  );
  const who = site.assigneeId ? await assignee(ctx, site.workspaceId, placeOf(site), site.assigneeId) : null;
  const created = await createIssue(ctx, me, {
    projectId: site.projectId,
    folderId: site.folderId,
    priority: site.priority,
    title,
    description,
    labels: [PIN_LABEL],
    assigneeId: who?._id,
  });
  const pinId = await ctx.db.insert('pins', {
    workspaceId: site.workspaceId,
    projectId: site.projectId,
    siteId: site._id,
    issueId: created.id,
    createdBy: me._id,
    origin,
    route,
    url,
    ...pin,
  });
  for (const s of shots)
    await ctx.db.insert('issueMedia', {
      workspaceId: site.workspaceId,
      issueId: created.id,
      storageId: s.storageId,
      createdBy: me._id,
      name: `${created.key.toLowerCase()}-${s.role}.${s.meta.contentType.split('/')[1].replace('jpeg', 'jpg')}`,
      contentType: s.meta.contentType,
      size: s.meta.size,
      role: s.role,
    });
  return {
    pinId,
    issueId: created.id,
    key: created.key,
    path: `/w/${site.workspaceId}/p/${site.projectId}/issues/${created.id}`,
  };
}

/** The frame's JSON, checked field by field: it comes from a browser, so nothing in it is trusted. */
function parsePin(raw: unknown): NewPin {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object' || typeof r.note !== 'string' || typeof r.url !== 'string' || !Array.isArray(r.shots))
    fail('bad_request', 'Send { note, url, target, page, evidence, shots }');
  const t = r.target as Record<string, unknown> | undefined;
  const p = r.page as Record<string, unknown> | undefined;
  const e = r.evidence as Record<string, unknown> | undefined;
  const str = (x: unknown) => typeof x === 'string';
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  const box = (x: unknown, keys: string[]) =>
    !!x && typeof x === 'object' && keys.every((k) => num((x as Record<string, unknown>)[k]));
  const optStr = (x: unknown) => x === undefined || str(x);
  const list = (x: unknown, ok: (i: Record<string, unknown>) => boolean) =>
    Array.isArray(x) && x.length <= 100 && x.every((i) => !!i && typeof i === 'object' && ok(i));
  const valid =
    !!t &&
    str(t.tag) &&
    ['testId', 'domId', 'role', 'name', 'text'].every((k) => optStr(t[k])) &&
    Array.isArray(t.css) &&
    t.css.length <= 10 &&
    t.css.every(str) &&
    box(t.rect, ['x', 'y', 'w', 'h']) &&
    box(t.point, ['x', 'y']) &&
    !!p &&
    str(p.title) &&
    box(p.viewport, ['w', 'h', 'dpr']) &&
    num(p.scrollY) &&
    str(p.userAgent) &&
    (p.theme === undefined || p.theme === 'light' || p.theme === 'dark') &&
    !!e &&
    list(e.console, (c) => str(c.level) && str(c.text) && num(c.at)) &&
    list(e.network, (n) => str(n.method) && str(n.url) && num(n.status) && num(n.ms) && num(n.at)) &&
    list(e.steps, (s) => str(s.kind) && str(s.label) && num(s.at)) &&
    optStr(r.build) &&
    optStr(r.title) &&
    r.shots.every(
      (s) =>
        !!s &&
        typeof s === 'object' &&
        str((s as { storageId?: unknown }).storageId) &&
        ['page', 'element'].includes((s as { role?: unknown }).role as string),
    );
  if (!valid) fail('bad_request', 'That pin is not in the expected shape');
  return raw as NewPin;
}

/** A screenshot this member just uploaded for this site, not claimed by anything yet. */
async function shotFor(ctx: MutationCtx, site: Doc<'sites'>, me: Doc<'members'>, raw: string) {
  const storageId = ctx.db.system.normalizeId('_storage', raw);
  const meta = storageId && (await ctx.db.system.get('_storage', storageId));
  if (!storageId || !meta) fail('bad_request', 'No such screenshot. Upload it again.');
  const grant = (meta as { grant?: { target: string; owner: string; workspace: string } }).grant;
  if (!grant || grant.target !== site._id || grant.owner !== me._id || grant.workspace !== site.workspaceId)
    fail('forbidden', 'That screenshot was not uploaded for this site');
  if ((await claimsOf(ctx, storageId)).count) fail('forbidden', 'That screenshot belongs to something else');
  if (!SHOT_TYPES.test(meta.contentType ?? '') || meta.size > SHOT_MAX_BYTES)
    fail('bad_request', 'Screenshots are PNG, JPEG or WebP, up to 8 MB');
  if (Date.now() - meta._creationTime > 60 * 60_000) fail('bad_request', 'That screenshot is too old. Take it again.');
  return { contentType: meta.contentType!, size: meta.size };
}

// ------------------------------------------------------------------ an issue's pins (signed in)

const pinOut = v.object({
  _id: v.id('pins'),
  site: v.string(),
  url: v.string(),
  route: v.string(),
  label: v.string(),
  browser: v.string(),
  target: pinTarget,
  page: pinPage,
  build: v.optional(v.string()),
  evidence: pinEvidence,
  by: v.string(),
  at: v.number(),
});

/** Where an issue was pinned, and its screenshots, for whoever can see the issue. */
export const issuePins = query({
  args: { issueId: v.id('issues') },
  returns: v.object({
    pins: v.array(pinOut),
    shots: v.array(v.object({ role: v.string(), url: v.string(), name: v.string() })),
  }),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    const me = issue && (await memberOf(ctx, issue.workspaceId));
    if (!issue || !me || !(await access(ctx, me).can(issue, 'issues', 'view'))) return { pins: [], shots: [] };
    return await pinsOf(ctx, issue);
  },
});

/** An issue's pins and screenshot links. Callers check access to the issue first. */
export async function pinsOf(ctx: QueryCtx, issue: Doc<'issues'>) {
  const rows = await ctx.db
    .query('pins')
    .withIndex('by_issueId', (q) => q.eq('issueId', issue._id))
    .take(20);
  const pins = [];
  for (const p of rows) {
    const site = await ctx.db.get('sites', p.siteId);
    const by = await ctx.db.get('members', p.createdBy);
    pins.push({
      _id: p._id,
      site: site?.name ?? 'A removed site',
      url: p.url,
      route: p.route,
      label: elementLabel(p.target),
      browser: browserOf(p.page.userAgent),
      target: p.target,
      page: p.page,
      build: p.build,
      evidence: p.evidence,
      by: by?.name ?? 'Someone',
      at: p._creationTime,
    });
  }
  const media = await ctx.db
    .query('issueMedia')
    .withIndex('by_issueId', (q) => q.eq('issueId', issue._id))
    .take(40);
  const shots = [];
  for (const m of media) {
    const url = await ctx.storage.getUrl(m.storageId);
    if (url) shots.push({ role: m.role, url, name: m.name });
  }
  return { pins, shots };
}

/** An issue's pins as agents read them (issue): where it is, how to find it again, what led up to
 *  it and links to the screenshots. Nothing when the issue has no pins. */
export async function pinsForAgent(ctx: QueryCtx, issue: Doc<'issues'>) {
  const { pins, shots } = await pinsOf(ctx, issue);
  if (!pins.length && !shots.length) return {};
  return {
    pins: pins.map((p) => ({
      site: p.site,
      page: p.url,
      element: p.label,
      find_by: {
        test_id: p.target.testId,
        id: p.target.domId,
        role: p.target.role,
        name: p.target.name,
        text: p.target.text,
        css: p.target.css,
      },
      viewport: `${p.page.viewport.w}x${p.page.viewport.h} at ${p.page.viewport.dpr}x${p.page.theme ? `, ${p.page.theme}` : ''}`,
      browser: p.browser,
      ...(p.build ? { build: p.build } : {}),
      console: p.evidence.console.map((c) => `${c.level}: ${c.text}`),
      requests: p.evidence.network.map((r) => `${r.method} ${r.url} → ${r.status} in ${Math.round(r.ms)} ms`),
      steps: p.evidence.steps.map((s) => `${s.kind}: ${s.label}`),
      by: p.by,
      at: new Date(p.at).toISOString(),
    })),
    screenshots: shots.map((s) => ({ kind: s.role, url: s.url })),
  };
}
