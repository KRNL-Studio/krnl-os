import { v } from 'convex/values';
import { paginationOptsValidator } from 'convex/server';
import { action, internalAction, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { ActionCtx, MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { issueStatus } from './schema';
import { access, assertCanAt, atLeast, fail, isAdmin, liveProject, memberOf, requireMember, visibleProjectIds } from './lib/access';
import { deciderFor } from './deleteForever';
import { projectFor } from './agentApi';
import { agentMember, caller, type Caller } from './lib/agentCaller';
import { takeVisible } from './lib/scan';
import { dropRepo } from './lib/releaseFeeds';
import { forwardToReleases, rememberGithubRelease } from './releaseFeeds';
import { addActivity } from './lib/issueActivity';
import { issueAt } from './lib/issueKeys';
import { hadKey, projectsWithKey, workspaceProjects } from './lib/projectKeys';
import { createIssue, moveFromGitHub, LABEL_MAX, LABELS_MAX, type GitHubCause } from './issues';
import {
  finishedKeys,
  githubConfig,
  gh,
  hasDoneWhen,
  GITHUB_INTERRUPTED,
  GitHubExchangeInterrupted,
  installationToken,
  issueKeys,
  pullKeys,
  signState,
  type Digest,
  type GitHubRepo,
  type GitHubConfig,
} from './lib/github';
import { sha256 } from './keys';
/* GitHub in Atlas (docs/github.md): connecting repositories to projects, linking pull requests
   and commits to issues, moving issues along, and the changelog. KRNL OS only reads GitHub. */

const WEEK = 7 * 24 * 60 * 60_000;
const STATE_TTL = 60 * 60_000;
const REPOS_PER_PROJECT = 20;

/** A project an owner or admin manages GitHub for: the signed-in person's, or with `as` an agent's over the API, which
 *  decides as its device's owner, never in a run (KOB-140). */
async function managed(ctx: QueryCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const project = await liveProject(ctx, projectId);
  if (!project || (as && project.workspaceId !== as.workspaceId)) fail('not_found', 'No such project');
  const me = as ?? (await requireMember(ctx, project.workspaceId));
  if (as) {
    const visible = await visibleProjectIds(ctx, as);
    if (visible !== 'all' && !visible.has(projectId)) fail('not_found', 'No such project');
  }
  if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can connect GitHub');
  return { project, me };
}


/** A project whose issues the signed-in member, or the agent `as`, can see, or null. */
async function readable(ctx: QueryCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const project = await ctx.db.get('projects', projectId);
  if (!project || (as && project.workspaceId !== as.workspaceId)) return null;
  const me = as ?? (await memberOf(ctx, project.workspaceId));
  if (!me) return null;
  const ac = access(ctx, me);
  return atLeast((await ac.perms(projectId)).issues, 'view') ? { project, me, ac } : null;
}

const installations = (ctx: QueryCtx, workspaceId: Id<'workspaces'>) =>
  ctx.db
    .query('githubInstallations')
    .withIndex('by_workspaceId', (q) => q.eq('workspaceId', workspaceId))
    .take(20);

const projectRepos = (ctx: QueryCtx, projectId: Id<'projects'>) =>
  ctx.db
    .query('githubRepos')
    .withIndex('by_projectId', (q) => q.eq('projectId', projectId))
    .take(REPOS_PER_PROJECT);

const repoOut = v.object({
  _id: v.id('githubRepos'),
  fullName: v.string(),
  defaultBranch: v.string(),
  private: v.boolean(),
  automation: v.boolean(),
});

const strayOut = v.object({
  _id: v.id('githubStrays'),
  installationId: v.number(),
  repoId: v.number(),
  repo: v.string(),
  number: v.number(),
  url: v.string(),
  key: v.string(),
});
// One row per repository, and a project's repositories are few: dismissed ones are hidden, not deleted.
const STRAYS_SHOWN = 20;

const connectionFor = (ctx: QueryCtx, projectId: Id<'projects'>, memberId: Id<'members'>) =>
  ctx.db.query('githubConnectionAttempts').withIndex('by_projectId_and_memberId', (q) =>
    q.eq('projectId', projectId).eq('memberId', memberId)).unique();

const setupScope = { workspaceId: v.string(), memberId: v.string(), projectId: v.string(), exchange: v.string() };
const setupOutcome = v.union(v.literal('started'), v.literal('interrupted'), v.literal('connected'));

async function authorisedSetup(ctx: MutationCtx, a: { workspaceId: string; memberId: string; projectId: string }) {
  const projectId = ctx.db.normalizeId('projects', a.projectId);
  const memberId = ctx.db.normalizeId('members', a.memberId);
  const project = projectId ? await liveProject(ctx, projectId) : null;
  const member = memberId ? await ctx.db.get('members', memberId) : null;
  if (!project || !member || member.removed || !isAdmin(member) || project.workspaceId !== a.workspaceId
    || member.workspaceId !== project.workspaceId) fail('forbidden', 'Only an owner or admin can connect GitHub');
  return { project, member };
}

export const beginSetupExchange = internalMutation({
  args: setupScope,
  returns: setupOutcome,
  handler: async (ctx, a) => {
    const { project, member } = await authorisedSetup(ctx, a);
    const prior = await connectionFor(ctx, project._id, member._id);
    if (prior?.exchange === a.exchange) {
      if (prior.outcome === 'connected') return 'connected' as const;
      return 'interrupted' as const;
    }
    const values = { exchange: a.exchange, outcome: 'started' as const, changedAt: Date.now() };
    if (prior) await ctx.db.patch('githubConnectionAttempts', prior._id, values);
    else await ctx.db.insert('githubConnectionAttempts', { projectId: project._id, memberId: member._id, ...values });
    return 'started' as const;
  },
});

export const finishSetupExchange = internalMutation({
  args: { ...setupScope, interrupted: v.boolean() },
  handler: async (ctx, a) => {
    const { project, member } = await authorisedSetup(ctx, a);
    const prior = await connectionFor(ctx, project._id, member._id);
    if (prior?.exchange !== a.exchange || prior.outcome !== 'started') return;
    if (a.interrupted)
      await ctx.db.patch('githubConnectionAttempts', prior._id, { outcome: 'interrupted', changedAt: Date.now() });
    else if (prior.installation)
      await ctx.db.patch('githubConnectionAttempts', prior._id, { outcome: undefined, exchange: undefined });
    else
      await ctx.db.delete('githubConnectionAttempts', prior._id);
  },
});

export const recordInstallationExchange = internalMutation({
  args: {
    projectId: v.id('projects'), id: v.string(),
    phase: v.union(v.literal('started'), v.literal('interrupted'), v.literal('finished')),
    caller: v.optional(v.object(caller)),
  },
  handler: async (ctx, { projectId, id, phase, caller: c }) => {
    const { me } = await managed(ctx, projectId, await agentMember(ctx, c));
    const owner = c ? await deciderFor(ctx, me, 'decide') : me;
    const prior = await connectionFor(ctx, projectId, owner._id);
    if (phase === 'started') {
      const installation = { id, interrupted: false, startedAt: Date.now() };
      if (prior) await ctx.db.patch('githubConnectionAttempts', prior._id, { installation });
      else await ctx.db.insert('githubConnectionAttempts', {
        projectId, memberId: owner._id, installation, changedAt: Date.now(),
      });
    } else if (prior?.installation?.id === id) {
      if (phase === 'interrupted')
        await ctx.db.patch('githubConnectionAttempts', prior._id, { installation: { ...prior.installation, interrupted: true } });
      else if (prior.outcome)
        await ctx.db.patch('githubConnectionAttempts', prior._id, { installation: undefined });
      else
        await ctx.db.delete('githubConnectionAttempts', prior._id);
    }
  },
});

async function tokenForProject(
  ctx: ActionCtx, projectId: Id<'projects'>, c: GitHubConfig, installationId: number, by?: Caller,
) {
  const args = { projectId, id: crypto.randomUUID(), ...(by ? { caller: by } : {}) };
  const record = (phase: 'started' | 'interrupted' | 'finished') =>
    ctx.runMutation(internal.github.recordInstallationExchange, { ...args, phase });
  await record('started');
  let token: string;
  try {
    token = await installationToken(c, installationId);
  } catch (error) {
    const interrupted = error instanceof GitHubExchangeInterrupted;
    await record(interrupted ? 'interrupted' : 'finished');
    if (interrupted) return fail('github_connection_interrupted', GITHUB_INTERRUPTED);
    throw error;
  }
  await record('finished');
  return token;
}

/** What a project has connected, and, for those who manage it, the GitHub accounts Atlas is installed on. */
export const forProject = query({
  args: { projectId: v.id('projects') },
  returns: v.union(
    v.null(),
    v.object({
      configured: v.boolean(),
      canManage: v.boolean(),
      connectionInterrupted: v.optional(v.literal(true)),
      repos: v.array(repoOut),
      installations: v.array(
        v.object({ installationId: v.number(), account: v.string(), accountType: v.string(), suspended: v.boolean() }),
      ),
      // KOB-128: whether the workspace has the App installed anywhere, whether an owner or admin said this project has
      // no code, and, for them, pull requests in repositories no project is connected to that name its issues.
      installed: v.boolean(),
      noRepository: v.boolean(),
      strays: v.array(strayOut),
    }),
  ),
  handler: async (ctx, { projectId }) => await forProjectFor(ctx, projectId),
});

/** A project's GitHub connection as its page shows it: the browser's, or an agent's with `as` (KOB-140), which may
 *  manage it when its device's owner may. */
export async function forProjectFor(ctx: QueryCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const r = await readable(ctx, projectId, as);
  if (!r) return null;
  // In a run nobody decides, so the page reads as a viewer's.
  const decider = as ? await deciderFor(ctx, as, 'decide').catch(() => null) : r.me;
  const canManage = !!decider && isAdmin(decider);
  const connection = canManage && !as ? await connectionFor(ctx, projectId, r.me._id) : null;
  const at = Date.now();
  const installation = connection?.installation;
  const interrupted = connection?.outcome === 'interrupted'
    || (connection?.outcome === 'started' && at - connection.changedAt >= 120_000)
    || (installation && (installation.interrupted || at - installation.startedAt >= 30_000));
  const all = await installations(ctx, r.project.workspaceId);
  const strays = canManage
    ? await ctx.db
        .query('githubStrays')
        .withIndex('by_projectId_and_repoId', (q) => q.eq('projectId', projectId))
        .take(STRAYS_SHOWN)
    : [];
  return {
    configured: githubConfig() !== null,
    canManage,
    ...(interrupted ? { connectionInterrupted: true as const } : {}),
    repos: (await projectRepos(ctx, projectId)).map((x) => ({
      _id: x._id,
      fullName: x.fullName,
      defaultBranch: x.defaultBranch,
      private: x.private,
      automation: x.automation,
    })),
    installations: canManage
      ? all.map((i) => ({
          installationId: i.installationId,
          account: i.account,
          accountType: i.accountType,
          suspended: i.suspended ?? false,
        }))
      : [],
    installed: all.some((i) => !i.suspended),
    noRepository: r.project.noRepository ?? false,
    strays: strays
      .filter((x) => !x.dismissed)
      .map((x) => ({
        _id: x._id,
        installationId: x.installationId,
        repoId: x.repoId,
        repo: x.repo,
        number: x.number,
        url: x.url,
        key: x.key,
      })),
  };
}

/** Where to send someone to install the App on a GitHub account, carrying who they are. */
export const connectUrl = mutation({
  args: { projectId: v.id('projects') },
  returns: v.string(),
  handler: async (ctx, { projectId }) => {
    const { project, me } = await managed(ctx, projectId);
    const c = githubConfig();
    if (!c) fail('bad_request', 'GitHub is not set up here yet');
    const state = signState(c.webhookSecret, {
      w: project.workspaceId,
      m: me._id,
      p: projectId,
      exp: Date.now() + STATE_TTL, nonce: crypto.randomUUID(),
    });
    return `https://github.com/apps/${encodeURIComponent(c.slug)}/installations/new?state=${encodeURIComponent(state)}`;
  },
});

/** Called from /api/github/setup once GitHub has said the person may use this installation. */
export const saveInstallation = internalMutation({
  args: {
    workspaceId: v.string(),
    memberId: v.string(),
    installationId: v.number(),
    account: v.string(),
    accountType: v.string(),
    setup: v.optional(v.object({ projectId: v.string(), exchange: v.string() })),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const workspaceId = ctx.db.normalizeId('workspaces', a.workspaceId);
    const memberId = ctx.db.normalizeId('members', a.memberId);
    const me = memberId ? await ctx.db.get('members', memberId) : null;
    if (!workspaceId || !me || me.workspaceId !== workspaceId || me.removed || !isAdmin(me))
      fail('forbidden', 'Only an owner or admin can connect GitHub');
    if (a.setup) {
      const { project } = await authorisedSetup(ctx, { ...a, projectId: a.setup.projectId });
      const attempt = await connectionFor(ctx, project._id, me._id);
      if (attempt?.exchange !== a.setup.exchange || attempt.outcome !== 'started')
        fail('github_connection_interrupted', GITHUB_INTERRUPTED);
      await ctx.db.patch('githubConnectionAttempts', attempt._id, {
        outcome: 'connected', installation: undefined, changedAt: Date.now(),
      });
    }
    const had = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installationId', (q) => q.eq('installationId', a.installationId))
      .unique();
    if (had && had.workspaceId !== workspaceId)
      fail('conflict', `KRNL OS on ${a.account} is already connected to another workspace`);
    if (had) await ctx.db.patch('githubInstallations', had._id, { account: a.account, accountType: a.accountType });
    else
      await ctx.db.insert('githubInstallations', {
        workspaceId,
        installationId: a.installationId,
        account: a.account,
        accountType: a.accountType,
        addedBy: me._id,
      });
    return null;
  },
});

/** For the actions below: the installations a manager may use for this project. */
export const managedInstallations = internalQuery({
  args: { projectId: v.id('projects'), caller: v.optional(v.object(caller)) },
  returns: v.object({
    installations: v.array(v.object({ installationId: v.number(), account: v.string() })),
    linked: v.array(v.number()),
  }),
  handler: async (ctx, { projectId, caller: c }) => {
    const { project } = await managed(ctx, projectId, await agentMember(ctx, c));
    return {
      installations: (await installations(ctx, project.workspaceId))
        .filter((i) => !i.suspended)
        .map((i) => ({ installationId: i.installationId, account: i.account })),
      linked: (await projectRepos(ctx, projectId)).map((r) => r.repoId),
    };
  },
});

const available = v.object({
  installationId: v.number(),
  account: v.string(),
  repoId: v.number(),
  fullName: v.string(),
  private: v.boolean(),
  linked: v.boolean(),
});

/** The repositories the workspace's installations can see, to pick from. */
export const availableRepos = action({
  args: { projectId: v.id('projects') },
  returns: v.array(available),
  handler: async (ctx, { projectId }) => await availableFor(ctx, projectId),
});

async function availableFor(ctx: ActionCtx, projectId: Id<'projects'>, by?: Caller) {
  const c = githubConfig();
  if (!c) fail('bad_request', 'GitHub is not set up here yet');
  const m = await ctx.runQuery(internal.github.managedInstallations, { projectId, ...(by ? { caller: by } : {}) });
  const linked = new Set(m.linked);
  const out: {
    installationId: number;
    account: string;
    repoId: number;
    fullName: string;
    private: boolean;
    linked: boolean;
  }[] = [];
  for (const i of m.installations) {
    const token = await tokenForProject(ctx, projectId, c, i.installationId, by);
    for (let page = 1; page <= 5; page++) {
      const r = await gh<{ repositories: GitHubRepo[] }>(
        `/installation/repositories?per_page=100&page=${page}`,
        token,
      );
      for (const repo of r.repositories)
        out.push({
          installationId: i.installationId,
          account: i.account,
          repoId: repo.id,
          fullName: repo.full_name,
          private: repo.private,
          linked: linked.has(repo.id),
        });
      if (r.repositories.length < 100) break;
    }
  }
  return out.sort((a, b) => a.fullName.localeCompare(b.fullName));
}

/** Connects a repository to a project, after asking GitHub that the installation can see it. */
export const linkRepo = action({
  args: { projectId: v.id('projects'), installationId: v.number(), repoId: v.number() },
  returns: v.id('githubRepos'),
  handler: async (ctx, a): Promise<Id<'githubRepos'>> => await linkRepoFor(ctx, a),
});

async function linkRepoFor(ctx: ActionCtx, { projectId, installationId, repoId }: { projectId: Id<'projects'>; installationId: number; repoId: number }, by?: Caller): Promise<Id<'githubRepos'>> {
  const c = githubConfig();
  if (!c) fail('bad_request', 'GitHub is not set up here yet');
  const m = await ctx.runQuery(internal.github.managedInstallations, { projectId, ...(by ? { caller: by } : {}) });
  if (!m.installations.some((i) => i.installationId === installationId))
    fail('forbidden', 'That GitHub account is not connected to this workspace');
  const token = await tokenForProject(ctx, projectId, c, installationId, by);
  const repo = await gh<GitHubRepo>(`/repositories/${repoId}`, token);
  const saved = await ctx.runMutation(internal.github.saveRepo, {
    ...(by ? { caller: by } : {}),
    projectId,
    installationId,
    repoId: repo.id,
    fullName: repo.full_name,
    defaultBranch: repo.default_branch,
    private: repo.private,
  });
  // Once, when it is first connected: what merged before, for a person to accept or dismiss (KOB-128). The
  // repository is connected either way, so GitHub failing here only means no suggestions.
  if (saved.fresh) {
    try {
      await ctx.runMutation(internal.github.saveProposals, {
        id: saved.id,
        pulls: await recentMerges(token, repo.full_name),
      });
    } catch (err) {
      console.error(`[github] could not read the pull requests merged in ${repo.full_name}`, err);
    }
  }
  return saved.id;
}

export const saveRepo = internalMutation({
  args: {
    caller: v.optional(v.object(caller)),
    projectId: v.id('projects'),
    installationId: v.number(),
    repoId: v.number(),
    fullName: v.string(),
    defaultBranch: v.string(),
    private: v.boolean(),
  },
  returns: v.object({ id: v.id('githubRepos'), fresh: v.boolean() }),
  handler: async (ctx, a) => {
    const { project, me } = await managed(ctx, a.projectId, await agentMember(ctx, a.caller));
    const inst = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installationId', (q) => q.eq('installationId', a.installationId))
      .unique();
    if (!inst || inst.workspaceId !== project.workspaceId)
      fail('forbidden', 'That GitHub account is not connected to this workspace');
    const repos = await projectRepos(ctx, a.projectId);
    const had = repos.find((r) => r.repoId === a.repoId);
    if (had) return { id: had._id, fresh: false };
    if (repos.length >= REPOS_PER_PROJECT)
      fail('bad_request', `A project can have at most ${REPOS_PER_PROJECT} repositories`);
    // What it said about this repository while it was not connected is answered now.
    const stray = await ctx.db
      .query('githubStrays')
      .withIndex('by_projectId_and_repoId', (q) => q.eq('projectId', a.projectId).eq('repoId', a.repoId))
      .unique();
    if (stray) await ctx.db.delete('githubStrays', stray._id);
    const id = await ctx.db.insert('githubRepos', {
      workspaceId: project.workspaceId,
      projectId: a.projectId,
      installationId: a.installationId,
      repoId: a.repoId,
      fullName: a.fullName,
      defaultBranch: a.defaultBranch,
      private: a.private,
      automation: true,
      addedBy: me._id,
    });
    return { id, fresh: true };
  },
});

async function managedRepo(ctx: QueryCtx, id: Id<'githubRepos'>, as?: Doc<'members'>) {
  const repo = await ctx.db.get('githubRepos', id);
  if (!repo) fail('not_found', 'That repository is not connected');
  const { me } = await managed(ctx, repo.projectId, as);
  return { repo, me };
}

/** Disconnects a repository. What it already linked stays, as a record of the work. */
export const unlinkRepo = mutation({
  args: { id: v.id('githubRepos') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    await unlinkRepoFor(ctx, id);
    return null;
  },
});

/* The app's mutations below and the agent API (KOB-140) share these. `as` is an agent over the API. */
export async function unlinkRepoFor(ctx: MutationCtx, id: Id<'githubRepos'>, as?: Doc<'members'>) {
  await managedRepo(ctx, id, as);
  await dropRepo(ctx, id);
}

export const setAutomation = mutation({
  args: { id: v.id('githubRepos'), automation: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, automation }) => {
    await setAutomationFor(ctx, id, automation);
    return null;
  },
});

export async function setAutomationFor(ctx: MutationCtx, id: Id<'githubRepos'>, automation: boolean, as?: Doc<'members'>) {
  await managedRepo(ctx, id, as);
  await ctx.db.patch('githubRepos', id, { automation });
}

/** An owner or admin says this project has no code, so it needs no repository and shows no banner asking for one. */
export const setNoRepository = mutation({
  args: { projectId: v.id('projects'), noRepository: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { projectId, noRepository }) => {
    await setNoRepositoryFor(ctx, projectId, noRepository);
    return null;
  },
});

export async function setNoRepositoryFor(ctx: MutationCtx, projectId: Id<'projects'>, noRepository: boolean, as?: Doc<'members'>) {
  await managed(ctx, projectId, as);
  await ctx.db.patch('projects', projectId, { noRepository: noRepository || undefined });
}

/** An owner or admin says a repository that named this project's issues is not for this project. */
export const dismissStray = mutation({
  args: { id: v.id('githubStrays') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const stray = await ctx.db.get('githubStrays', id);
    if (!stray) return null;
    await dismissStrayFor(ctx, stray);
    return null;
  },
});

export async function dismissStrayFor(ctx: MutationCtx, stray: Doc<'githubStrays'>, as?: Doc<'members'>) {
  await managed(ctx, stray.projectId, as);
  await ctx.db.patch('githubStrays', stray._id, { dismissed: true });
}

/* ------------------------------------------------------------------ backfill (KOB-128) */

const DAY = 24 * 60 * 60_000;
const BACKFILL_DAYS = 30;
const BACKFILL_PAGES = 3;
const PROPOSALS_MADE = 200;
const PROPOSALS_SHOWN = 50;

type ClosedPull = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  user?: { login: string } | null;
  head: { ref: string };
  merged_at: string | null;
  updated_at: string;
};

const mergedPull = v.object({
  number: v.number(),
  url: v.string(),
  title: v.string(),
  author: v.optional(v.string()),
  mergedAt: v.number(),
  keys: v.array(v.string()),
});

/** The pull requests merged in a repository in the last 30 days that say they finish an issue, newest first. */
async function recentMerges(token: string, fullName: string, now = Date.now()) {
  const since = now - BACKFILL_DAYS * DAY;
  const out: (typeof mergedPull.type)[] = [];
  for (let page = 1; page <= BACKFILL_PAGES; page++) {
    const pulls = await gh<ClosedPull[]>(
      `/repos/${fullName}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
      token,
    );
    for (const p of pulls) {
      const mergedAt = p.merged_at ? Date.parse(p.merged_at) : NaN;
      if (!(mergedAt >= since)) continue;
      const keys = [...finishedKeys(p.head.ref, p.title, p.body ?? '')];
      if (keys.length)
        out.push({
          number: p.number,
          url: p.html_url,
          title: p.title.slice(0, 300),
          author: p.user?.login,
          mergedAt,
          keys: keys.slice(0, 20),
        });
    }
    if (pulls.length < 100 || Date.parse(pulls[pulls.length - 1].updated_at) < since) break;
  }
  return out;
}

async function linkedPull(ctx: QueryCtx, issueId: Id<'issues'>, repoId: number, number: number) {
  for await (const l of ctx.db
    .query('githubLinks')
    .withIndex('by_repoId_and_kind_and_number', (q) => q.eq('repoId', repoId).eq('kind', 'pull').eq('number', number)))
    if (l.issueId === issueId) return l;
  return null;
}

/** Records what a newly connected repository merged for this project's open issues. Nothing moves until a person
 *  accepts it. */
export const saveProposals = internalMutation({
  args: { id: v.id('githubRepos'), pulls: v.array(mergedPull) },
  returns: v.number(),
  handler: async (ctx, { id, pulls }) => {
    const repo = await ctx.db.get('githubRepos', id);
    const project = repo && (await liveProject(ctx, repo.projectId));
    if (!repo || !project) return 0;
    let made = 0;
    for (const p of pulls) {
      for (const k of p.keys) {
        const [, key, number] = /^(.+)-(\d+)$/.exec(k) ?? [];
        if (!key || !(await hadKey(ctx, project, key))) continue;
        const issue = await issueAt(ctx, project._id, Number(number));
        if (!issue || issue.projectId !== project._id || issue.status === 'done' || issue.status === 'canceled') continue;
        if (await linkedPull(ctx, issue._id, repo.repoId, p.number)) continue;
        const had = await ctx.db
          .query('githubProposals')
          .withIndex('by_issueId_and_repoId_and_number', (q) =>
            q.eq('issueId', issue._id).eq('repoId', repo.repoId).eq('number', p.number),
          )
          .first();
        if (had) continue;
        await ctx.db.insert('githubProposals', {
          workspaceId: project.workspaceId,
          projectId: project._id,
          issueId: issue._id,
          repoId: repo.repoId,
          repo: repo.fullName,
          number: p.number,
          url: p.url,
          title: p.title,
          author: p.author,
          mergedAt: p.mergedAt,
        });
        if (++made >= PROPOSALS_MADE) return made;
      }
    }
    return made;
  },
});

const proposalOut = v.object({
  _id: v.id('githubProposals'),
  repo: v.string(),
  number: v.number(),
  url: v.string(),
  title: v.string(),
  author: v.optional(v.string()),
  mergedAt: v.number(),
  issueId: v.id('issues'),
  key: v.string(),
  issueTitle: v.string(),
  status: issueStatus,
  // Where accepting it moves the issue: Done, or In review when its description has a "Done when" list (KOB-71).
  to: issueStatus,
});

/** What connecting a repository found: merged pull requests that finish issues here still open, newest first. */
export const proposals = query({
  args: { projectId: v.id('projects') },
  returns: v.union(v.null(), v.object({ canAccept: v.boolean(), rows: v.array(proposalOut) })),
  handler: async (ctx, { projectId }) => await proposalsFor(ctx, projectId),
});

export async function proposalsFor(ctx: QueryCtx, projectId: Id<'projects'>, as?: Doc<'members'>) {
  const r = await readable(ctx, projectId, as);
  if (!r) return null;
  // Those whose issue has since been finished, moved away or hidden from this person are passed over.
  const issues = new Map<Id<'issues'>, Doc<'issues'>>();
  const { rows } = await takeVisible(
    ctx.db
      .query('githubProposals')
      .withIndex('by_projectId_and_mergedAt', (q) => q.eq('projectId', projectId))
      .order('desc'),
    PROPOSALS_SHOWN,
    async (p) => {
      const issue = await ctx.db.get('issues', p.issueId);
      if (!issue || issue.projectId !== projectId || issue.status === 'done' || issue.status === 'canceled')
        return false;
      if (!(await r.ac.can(issue, 'issues', 'view'))) return false;
      issues.set(issue._id, issue);
      return true;
    },
    500,
  );
  return {
    canAccept: atLeast((await r.ac.perms(projectId)).issues, 'edit'),
    rows: rows.map((p) => {
      const issue = issues.get(p.issueId)!;
      return {
        _id: p._id,
        repo: p.repo,
        number: p.number,
        url: p.url,
        title: p.title,
        author: p.author,
        mergedAt: p.mergedAt,
        issueId: issue._id,
        key: `${r.project.key}-${issue.number}`,
        issueTitle: issue.title,
        status: issue.status,
        to: hasDoneWhen(issue.description) ? ('in_review' as const) : ('done' as const),
      };
    }),
  };
}

/** A proposal, and its issue, for a member who may edit that issue. */
async function decidable(ctx: MutationCtx, id: Id<'githubProposals'>, as?: Doc<'members'>) {
  const proposal = await ctx.db.get('githubProposals', id);
  if (!proposal || (as && proposal.workspaceId !== as.workspaceId)) return null;
  const me = as ?? (await requireMember(ctx, proposal.workspaceId));
  const issue = await ctx.db.get('issues', proposal.issueId);
  if (!issue) {
    await ctx.db.delete('githubProposals', id);
    return null;
  }
  await assertCanAt(ctx, me, issue, 'issues', 'edit', 'issue');
  return { proposal, issue, me };
}

/** Links each pull request to its issue and moves the issue as the merge would have, had the repository been
 *  connected then. */
export const acceptProposals = mutation({
  args: { ids: v.array(v.id('githubProposals')) },
  returns: v.number(),
  handler: async (ctx, { ids }) => await acceptProposalsFor(ctx, ids),
});

export async function acceptProposalsFor(ctx: MutationCtx, ids: Id<'githubProposals'>[], as?: Doc<'members'>) {
  if (ids.length > PROPOSALS_SHOWN) fail('bad_request', `Accept at most ${PROPOSALS_SHOWN} at once`);
  let accepted = 0;
  for (const id of ids) {
    const d = await decidable(ctx, id, as);
    if (!d) continue;
    const { proposal: p, issue, me } = d;
    const ref = `${p.repo}#${p.number}`;
    if (!(await linkedPull(ctx, issue._id, p.repoId, p.number))) {
      await ctx.db.insert('githubLinks', {
        workspaceId: issue.workspaceId,
        projectId: issue.projectId,
        issueId: issue._id,
        repoId: p.repoId,
        repo: p.repo,
        kind: 'pull',
        number: p.number,
        title: p.title,
        url: p.url,
        author: p.author,
        state: 'merged',
        mergedAt: p.mergedAt,
        closes: true,
        at: p.mergedAt,
      });
      await addActivity(ctx, issue._id, {
        github: { login: p.author, url: p.url },
        kind: 'change',
        body: `linked pull request ${ref}: ${p.title}`,
      });
    }
    if (issue.status !== 'done' && issue.status !== 'canceled')
      await mergedFromGitHub(ctx, issue, {
        login: p.author,
        url: p.url,
        what: `pull request ${ref} was merged before the repository was connected; ${me.name} accepted it`,
      });
    await ctx.db.delete('githubProposals', id);
    accepted++;
  }
  return accepted;
}

/** Drops suggestions without moving anything. */
export const dismissProposals = mutation({
  args: { ids: v.array(v.id('githubProposals')) },
  returns: v.number(),
  handler: async (ctx, { ids }) => await dismissProposalsFor(ctx, ids),
});

export async function dismissProposalsFor(ctx: MutationCtx, ids: Id<'githubProposals'>[], as?: Doc<'members'>) {
  if (ids.length > PROPOSALS_SHOWN) fail('bad_request', `Dismiss at most ${PROPOSALS_SHOWN} at once`);
  let dismissed = 0;
  for (const id of ids) {
    if (!(await decidable(ctx, id, as))) continue;
    await ctx.db.delete('githubProposals', id);
    dismissed++;
  }
  return dismissed;
}

/* ------------------------------------------------------------------ import */

export const importTarget = internalQuery({
  args: { id: v.id('githubRepos'), caller: v.optional(v.object(caller)) },
  returns: v.object({ projectId: v.id('projects'), installationId: v.number(), fullName: v.string() }),
  handler: async (ctx, { id, caller: c }) => {
    const { repo } = await managedRepo(ctx, id, await agentMember(ctx, c));
    return { projectId: repo.projectId, installationId: repo.installationId, fullName: repo.fullName };
  },
});

const imported = v.object({
  number: v.number(),
  title: v.string(),
  body: v.string(),
  url: v.string(),
  author: v.optional(v.string()),
  labels: v.array(v.string()),
  createdAt: v.number(),
});

const IMPORT_PAGES = 10;

/** Copies a repository's open GitHub issues into the project, once. Ones already copied are skipped. */
export const importIssues = action({
  args: { id: v.id('githubRepos') },
  returns: v.object({ created: v.number(), skipped: v.number(), more: v.boolean() }),
  handler: async (ctx, { id }) => await importIssuesFor(ctx, id),
});

async function importIssuesFor(ctx: ActionCtx, id: Id<'githubRepos'>, by?: Caller) {
  const c = githubConfig();
  if (!c) fail('bad_request', 'GitHub is not set up here yet');
  const as = by ? { caller: by } : {};
  const t = await ctx.runQuery(internal.github.importTarget, { id, ...as });
  const token = await tokenForProject(ctx, t.projectId, c, t.installationId, by);
  let created = 0;
  let skipped = 0;
  let more = false;
  for (let page = 1; page <= IMPORT_PAGES; page++) {
    type Issue = {
      number: number;
      title: string;
      body?: string | null;
      html_url: string;
      user?: { login?: string } | null;
      labels: (string | { name?: string })[];
      created_at: string;
      pull_request?: unknown;
    };
    const rows = await gh<Issue[]>(
      `/repos/${t.fullName}/issues?state=open&sort=created&direction=asc&per_page=100&page=${page}`,
      token,
    );
    // The issues API lists pull requests too; those are linked, not imported.
    const issues = rows
      .filter((i) => !i.pull_request)
      .map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body ?? '',
        url: i.html_url,
        author: i.user?.login,
        labels: i.labels.map((l) => (typeof l === 'string' ? l : (l.name ?? ''))).filter(Boolean),
        createdAt: Date.parse(i.created_at) || Date.now(),
      }));
    if (issues.length) {
      const r = await ctx.runMutation(internal.github.importBatch, { id, issues, ...as });
      created += r.created;
      skipped += r.skipped;
    }
    if (rows.length < 100) break;
    if (page === IMPORT_PAGES) more = true;
  }
  return { created, skipped, more };
}

export const importBatch = internalMutation({
  args: { id: v.id('githubRepos'), issues: v.array(imported), caller: v.optional(v.object(caller)) },
  returns: v.object({ created: v.number(), skipped: v.number() }),
  handler: async (ctx, { id, issues, caller: c }) => {
    const { repo, me } = await managedRepo(ctx, id, await agentMember(ctx, c));
    const sourceProject = await sha256(repo.projectId);
    let created = 0;
    let skipped = 0;
    for (const i of issues) {
      const { rows: had } = await takeVisible(
        ctx.db
          .query('githubLinks')
          .withIndex('by_repoId_and_kind_and_number', (q) =>
            q.eq('repoId', repo.repoId).eq('kind', 'issue').eq('number', i.number),
          ),
        1,
        async (l) => l.workspaceId === repo.workspaceId && await importedIn(ctx, l, repo.projectId, sourceProject, me),
      );
      if (had.length) {
        skipped++;
        continue;
      }
      const labels = [
        ...new Set(i.labels.map((l) => l.trim().toLowerCase().slice(0, LABEL_MAX)).filter(Boolean)),
      ].slice(0, LABELS_MAX);
      const source = `Imported from [${repo.fullName}#${i.number}](${i.url})${i.author ? ` (opened by ${i.author})` : ''}.`;
      const { id: issueId } = await createIssue(ctx, me, {
        projectId: repo.projectId,
        title: i.title || `${repo.fullName}#${i.number}`,
        description: `${i.body.slice(0, 48_000)}${i.body ? '\n\n---\n' : ''}${source}`,
        labels,
      });
      await ctx.db.patch('issues', issueId, { createdAt: i.createdAt });
      await ctx.db.insert('githubLinks', {
        workspaceId: repo.workspaceId,
        projectId: repo.projectId,
        issueId,
        repoId: repo.repoId,
        repo: repo.fullName,
        kind: 'issue',
        importSource: sourceProject,
        number: i.number,
        title: i.title,
        url: i.url,
        author: i.author,
        state: 'open',
        at: i.createdAt,
      });
      created++;
    }
    return { created, skipped };
  },
});
/* ------------------------------------------------------------------ agents (KOB-140) */

/** The project an agent's GitHub call names, and, given `repo`, the repository connected to it by that full name. */
export const agentTarget = internalQuery({
  args: { caller: v.object(caller), project: v.string(), repo: v.optional(v.string()) },
  returns: v.object({ projectId: v.id('projects'), repoId: v.optional(v.id('githubRepos')) }),
  handler: async (ctx, a) => {
    const me = (await agentMember(ctx, a.caller))!;
    const project = (await projectFor(ctx as unknown as MutationCtx, me, a.project))!;
    await managed(ctx, project._id, me);
    if (a.repo === undefined) return { projectId: project._id };
    const repo = await connectedRepo(ctx, project._id, a.repo);
    return { projectId: project._id, repoId: repo._id };
  },
});
/** A repository connected to a project, by its full name (owner/name) in any case. */
export async function connectedRepo(ctx: QueryCtx, projectId: Id<'projects'>, name: string) {
  const want = name.trim().toLowerCase();
  const repos = await projectRepos(ctx, projectId);
  return (
    repos.find((r) => r.fullName.toLowerCase() === want) ??
    fail('not_found', `${name} is not connected to this project. ${repos.length ? `Connected: ${repos.map((r) => r.fullName).join(', ')}.` : 'None is.'}`)
  );
}

const repoName = (a: Record<string, unknown>) => {
  if (typeof a.repo !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(a.repo.trim())) fail('bad_request', 'repo is a repository\'s full name, like rohit3a/krnl-os');
  return a.repo.trim();
};

/** The GitHub tools that ask GitHub: list what the installations reach, connect one, and import its issues. */
export const agentCall = internalAction({
  args: { ...caller, action: v.string(), args: v.any() },
  returns: v.any(),
  handler: async (ctx, { action, args, ...c }): Promise<unknown> => {
    const a = (args && typeof args === 'object' && !Array.isArray(args) ? args : {}) as Record<string, unknown>;
    if (typeof a.project !== 'string' || !a.project.trim()) fail('bad_request', 'Name the project: its name, key or id');
    const by: Caller = { tokenHash: c.tokenHash, agent: c.agent, ...(c.grantTokenHash !== undefined ? { grantTokenHash: c.grantTokenHash } : {}) };
    if (action === 'github_repos') {
      const { projectId } = await ctx.runQuery(internal.github.agentTarget, { caller: by, project: a.project });
      return (await availableFor(ctx, projectId, by)).map((r) => ({ repo: r.fullName, account: r.account, private: r.private, connected: r.linked }));
    }
    if (action === 'github_link') {
      const name = repoName(a);
      const { projectId } = await ctx.runQuery(internal.github.agentTarget, { caller: by, project: a.project });
      const repo = (await availableFor(ctx, projectId, by)).find((r) => r.fullName.toLowerCase() === name.toLowerCase());
      if (!repo) fail('not_found', `KRNL OS cannot reach ${name}. Install the GitHub App on its account, or add the repository to the installation, on GitHub. github_repos lists what it reaches.`);
      await linkRepoFor(ctx, { projectId, installationId: repo.installationId, repoId: repo.repoId }, by);
      return { repo: repo.fullName, connected: true };
    }
    if (action === 'github_import_issues') {
      const { repoId } = await ctx.runQuery(internal.github.agentTarget, { caller: by, project: a.project, repo: repoName(a) });
      return await importIssuesFor(ctx, repoId!, by);
    }
    return fail('bad_request', 'Unknown GitHub tool');
  },
});

/* ------------------------------------------------------------------ webhooks */

type Connected = { row: Doc<'githubRepos'>; project: Doc<'projects'> };

/** The projects a repository is connected to, through this installation. Keeps their names current. */
async function connected(
  ctx: MutationCtx,
  installationId: number,
  repo: { id: number; fullName: string; defaultBranch?: string; private?: boolean },
) {
  // A project being deleted is passed over while walking, so it never takes the place of one still here (KOB-35).
  const { rows } = await takeVisible(
    ctx.db.query('githubRepos').withIndex('by_repoId', (q) => q.eq('repoId', repo.id)),
    50,
    async (r) => r.installationId === installationId && !!(await liveProject(ctx, r.projectId)),
  );
  const out: Connected[] = [];
  for (const row of rows) {
    const project = (await liveProject(ctx, row.projectId))!;
    const patch: Partial<Doc<'githubRepos'>> = {};
    if (row.fullName !== repo.fullName) patch.fullName = repo.fullName;
    if (repo.defaultBranch && row.defaultBranch !== repo.defaultBranch) patch.defaultBranch = repo.defaultBranch;
    if (repo.private !== undefined && row.private !== repo.private) patch.private = repo.private;
    if (Object.keys(patch).length) await ctx.db.patch('githubRepos', row._id, patch);
    out.push({ row, project });
  }
  return out;
}

/** The issues named by keys, in the projects connected to the repository. A key elsewhere links nothing. An old key
 *  of an issue that moved to another project links it only if that project is connected too. */
async function named(ctx: MutationCtx, places: Connected[], texts: (string | undefined)[]) {
  const out: { issue: Doc<'issues'>; place: Connected }[] = [];
  for (const { key, number } of issueKeys(...texts)) {
    for (const place of places) {
      if (!(await hadKey(ctx, place.project, key))) continue;
      const issue = await issueAt(ctx, place.project._id, number);
      const now = issue && places.find((p) => p.project._id === issue.projectId);
      if (issue && now && !out.some((o) => o.issue._id === issue._id)) out.push({ issue, place: now });
    }
  }
  return out;
}

const OPENED = new Set(['opened', 'reopened', 'ready_for_review']);
const EARLY = new Set(['triage', 'backlog', 'todo']);

/**
 * A merge finishes an issue, unless its description has a "Done when" list: a merge does not prove the
 * list is met, so the issue goes to In review for someone to confirm it (KOB-71).
 */
async function mergedFromGitHub(ctx: MutationCtx, issue: Doc<'issues'>, cause: GitHubCause) {
  if (!hasDoneWhen(issue.description)) return await moveFromGitHub(ctx, issue, 'done', cause);
  const review = { ...cause, what: `${cause.what}; confirm its Done when list, then mark it Done` };
  if (issue.status !== 'in_review') return await moveFromGitHub(ctx, issue, 'in_review', review);
  await addActivity(ctx, issue._id, { github: { login: cause.login, url: cause.url }, kind: 'change', body: review.what });
}

/**
 * A pull request in a repository the App can see but no project is connected to (KOB-128). Merging it moves nothing,
 * so each project with an issue it names says so, with Connect. One row per project and repository: the latest one.
 */
async function strayPull(ctx: MutationCtx, d: Extract<Digest, { kind: 'pull' }>) {
  const keys = issueKeys(d.branch, d.title, d.body);
  if (!keys.length) return;
  const inst = await ctx.db
    .query('githubInstallations')
    .withIndex('by_installationId', (q) => q.eq('installationId', d.installationId))
    .unique();
  if (!inst || inst.suspended) return;
  const projects = await workspaceProjects(ctx, inst.workspaceId);
  const seen = new Set<Id<'projects'>>();
  for (const { key, number } of keys) {
    for (const named of await projectsWithKey(ctx, projects, key)) {
      const issue = await issueAt(ctx, named._id, number);
      // An issue that has moved (KOB-52) is in the project it is in now.
      const project = issue && (await liveProject(ctx, issue.projectId));
      if (!issue || !project || seen.has(project._id)) continue;
      seen.add(project._id);
      const row = {
        workspaceId: project.workspaceId,
        projectId: project._id,
        installationId: d.installationId,
        repoId: d.repo.id,
        repo: d.repo.fullName,
        number: d.number,
        url: d.url,
        key: `${project.key}-${issue.number}`,
        at: d.at,
      };
      const had = await ctx.db
        .query('githubStrays')
        .withIndex('by_projectId_and_repoId', (q) => q.eq('projectId', project._id).eq('repoId', d.repo.id))
        .unique();
      if (had) await ctx.db.patch('githubStrays', had._id, row);
      else await ctx.db.insert('githubStrays', row);
    }
  }
}

async function onPull(ctx: MutationCtx, d: Extract<Digest, { kind: 'pull' }>) {
  const places = await connected(ctx, d.installationId, d.repo);
  if (!places.length) return await strayPull(ctx, d);
  const byProject = new Map(places.map((p) => [p.project._id, p]));
  const fields = {
    repo: d.repo.fullName,
    title: d.title,
    url: d.url,
    author: d.author,
    state: d.state,
    branch: d.branch,
    headSha: d.headSha,
    mergedAt: d.mergedAt,
    at: d.at,
  };
  // Links made earlier stay linked and keep up, even if the key has left the title since.
  const { rows: had } = await takeVisible(
    ctx.db
      .query('githubLinks')
      .withIndex('by_repoId_and_kind_and_number', (q) =>
        q.eq('repoId', d.repo.id).eq('kind', 'pull').eq('number', d.number),
      ),
    100,
    (l) => byProject.has(l.projectId),
  );
  const ref = `${d.repo.fullName}#${d.number}`;
  // What the pull request says now decides whether it finishes an issue, for links made earlier too. A key names the
  // issue it was given to, so an issue that has moved (KOB-52) is found by its old key and its new one alike, and
  // "Refs" by either rules out "Fixes" by the other.
  const issuesOf = async (keys: Set<string>, projects: Doc<'projects'>[]) => {
    const out = new Set<Id<'issues'>>();
    for (const k of keys) {
      const [, key, number] = /^(.+)-(\d+)$/.exec(k) ?? [];
      for (const project of projects) {
        const issue = (await hadKey(ctx, project, key)) ? await issueAt(ctx, project._id, Number(number)) : null;
        if (issue) out.add(issue._id);
      }
    }
    return out;
  };
  const { finishes, partOf } = pullKeys(d.branch, d.title, d.body);
  // "Refs" by any key an issue has had holds it back, even one from a project no longer connected here: it can only
  // ever stop an issue finishing. Finishing needs a connected project. A key an issue had before it moved is found as
  // it was then, whatever its old project is called now.
  const workspaces = [...new Set(places.map((p) => p.project.workspaceId))];
  const everywhere = await Promise.all(workspaces.map((w) => workspaceProjects(ctx, w)));
  // The connected projects too: a workspace's list stops at 500 projects.
  const known = [...new Map([...everywhere.flat(), ...places.map((p) => p.project)].map((p) => [p._id, p])).values()];
  const only = await issuesOf(partOf, known);
  // A key a project in the issue's workspace has now names its issue there, as it does everywhere else. Only one no
  // project there has now is read as an old key, and only of an issue that had it. Past the 500-project list, an old
  // key may hold back an issue too, which can only keep it open.
  const current = new Map(
    workspaces.map((w) => [w, new Set(known.filter((p) => p.workspaceId === w).map((p) => p.key.toUpperCase()))]),
  );
  const heldByOldKey = async (issueId: Id<'issues'>) => {
    for await (const moved of ctx.db.query('issueMoves').withIndex('by_issueId', (q) => q.eq('issueId', issueId))) {
      const key = moved.key?.toUpperCase();
      if (key && partOf.has(key) && !current.get(moved.workspaceId)?.has(key.replace(/-\d+$/, ''))) return true;
    }
    return false;
  };
  const finishing = new Set<Id<'issues'>>();
  for (const id of await issuesOf(finishes, places.map((p) => p.project)))
    if (!only.has(id) && !(await heldByOldKey(id))) finishing.add(id);
  const linked = new Set<Id<'issues'>>();
  const targets: { issueId: Id<'issues'>; place: Connected; fresh: boolean; closes: boolean }[] = [];
  for (const l of had) {
    const issue = await ctx.db.get('issues', l.issueId);
    if (!issue) continue;
    const closes = finishing.has(issue._id);
    // A link keeps the project whose connection made it, so it keeps up after its issue moves elsewhere. Only the
    // project the issue is in now moves the issue, by its own rules, and only if it is connected here too.
    await ctx.db.patch('githubLinks', l._id, { ...fields, closes, checks: l.headSha === d.headSha ? l.checks : undefined });
    linked.add(l.issueId);
    const place = byProject.get(issue.projectId);
    if (place) targets.push({ issueId: l.issueId, place, fresh: false, closes });
  }
  for (const { issue, place } of await named(ctx, places, [d.branch, d.title, d.body])) {
    if (linked.has(issue._id)) continue;
    linked.add(issue._id);
    const closes = finishing.has(issue._id);
    await ctx.db.insert('githubLinks', {
      workspaceId: issue.workspaceId,
      projectId: issue.projectId,
      issueId: issue._id,
      repoId: d.repo.id,
      kind: 'pull',
      number: d.number,
      ...fields,
      closes,
    });
    await addActivity(ctx, issue._id, {
      github: { login: d.author, url: d.url },
      kind: 'change',
      body: closes
        ? `linked pull request ${ref}: ${d.title}`
        : `linked pull request ${ref} (merging it will not close this issue): ${d.title}`,
    });
    targets.push({ issueId: issue._id, place, fresh: true, closes });
  }

  // Forward only: an issue a person has moved on, or back, is left where they put it. Only a pull request
  // that says it finishes an issue moves it.
  for (const t of targets) {
    if (!t.place.row.automation || !t.closes) continue;
    const issue = await ctx.db.get('issues', t.issueId);
    if (!issue) continue;
    if (
      d.state === 'merged' &&
      (d.action === 'closed' || t.fresh) &&
      issue.status !== 'done' &&
      issue.status !== 'canceled'
    )
      await mergedFromGitHub(ctx, issue, { login: d.author, url: d.url, what: `pull request ${ref} was merged` });
    else if (d.state === 'open' && (OPENED.has(d.action) || t.fresh) && EARLY.has(issue.status))
      await moveFromGitHub(ctx, issue, 'in_progress', {
        login: d.author,
        url: d.url,
        what: `pull request ${ref} was opened`,
      });
  }
}

const COMMITS_PER_PUSH = 100;

async function onPush(ctx: MutationCtx, d: Extract<Digest, { kind: 'push' }>) {
  const places = await connected(ctx, d.installationId, d.repo);
  if (!places.length) return;
  for (const c of d.commits.slice(0, COMMITS_PER_PUSH)) {
    const found = await named(ctx, places, [d.branch, c.message]);
    if (!found.length) continue;
    const had = new Set(
      (
        await ctx.db
          .query('githubLinks')
          .withIndex('by_repoId_and_sha', (q) => q.eq('repoId', d.repo.id).eq('sha', c.sha))
          .take(100)
      ).map((l) => l.issueId),
    );
    for (const { issue } of found) {
      if (had.has(issue._id)) continue;
      had.add(issue._id);
      await ctx.db.insert('githubLinks', {
        workspaceId: issue.workspaceId,
        projectId: issue.projectId,
        issueId: issue._id,
        repoId: d.repo.id,
        repo: d.repo.fullName,
        kind: 'commit',
        sha: c.sha,
        title: c.message.split('\n')[0].slice(0, 300),
        url: c.url,
        author: c.author,
        branch: d.branch,
        at: c.at,
      });
    }
  }
}

const ISSUES_PER_RELEASE = 200;

async function onRelease(ctx: MutationCtx, d: Extract<Digest, { kind: 'release' }>) {
  const places = await connected(ctx, d.installationId, d.repo);
  // A project being deleted takes nothing more (KOB-35): its entries go with it.
  const { rows: entries } = await takeVisible(
    ctx.db.query('changelogEntries').withIndex('by_releaseId', (q) => q.eq('releaseId', d.id)),
    50,
    async (e) => e.repoId === d.repo.id && !!(await liveProject(ctx, e.projectId)),
  );
  const identity = ['release', d.repo.id, d.id, d.action,
    d.action === 'edited' ? [d.tag, d.name, d.notes, d.url, d.prerelease, d.previous ?? [null, null]] : null];
  const workspaces = new Set([...places.map(({ project }) => project.workspaceId), ...entries.map((entry) => entry.workspaceId)]);
  const fresh = new Set<Id<'workspaces'>>();
  for (const workspaceId of workspaces) {
    if (await rememberGithubRelease(ctx, workspaceId, identity)) fresh.add(workspaceId);
  }
  if (d.action === 'deleted') {
    for (const e of entries)
      if (fresh.has(e.workspaceId)) await ctx.db.delete('changelogEntries', e._id);
    return;
  }
  if (d.action === 'edited') {
    for (const e of entries.filter((entry) => fresh.has(entry.workspaceId)))
      await ctx.db.patch('changelogEntries', e._id, {
        tag: d.tag,
        name: d.name,
        notes: d.notes,
        url: d.url,
        prerelease: d.prerelease,
      });
    return;
  }
  const already = new Set(entries.map((e) => e.projectId));
  for (const { project } of places) {
    if (!fresh.has(project.workspaceId) || already.has(project._id)) continue;
    const previous = await ctx.db
      .query('changelogEntries')
      .withIndex('by_projectId_and_repoId_and_publishedAt', (q) =>
        q.eq('projectId', project._id).eq('repoId', d.repo.id).lt('publishedAt', d.publishedAt),
      )
      .order('desc')
      .first();
    // Pull requests merged since the release before this one: what this release shipped.
    // Only issues a pull request finished: one that was part of an issue leaves it unfinished (KOB-70).
    // Links from before that have no `closes` and finished their issue.
    const { rows: merged } = await takeVisible(
      ctx.db
        .query('githubLinks')
        .withIndex('by_projectId_and_repoId_and_mergedAt', (q) =>
          q
            .eq('projectId', project._id)
            .eq('repoId', d.repo.id)
            .gt('mergedAt', previous?.publishedAt ?? 0)
            .lte('mergedAt', d.publishedAt),
        ),
      ISSUES_PER_RELEASE * 2,
      (l) => l.closes !== false,
    );
    const issueIds = [...new Set(merged.map((l) => l.issueId))].slice(0, ISSUES_PER_RELEASE);
    await ctx.db.insert('changelogEntries', {
      workspaceId: project.workspaceId,
      projectId: project._id,
      repoId: d.repo.id,
      repo: d.repo.fullName,
      releaseId: d.id,
      tag: d.tag,
      name: d.name,
      notes: d.notes,
      url: d.url,
      author: d.author,
      prerelease: d.prerelease,
      publishedAt: d.publishedAt,
      issueIds,
    });
  }
}

async function onChecks(ctx: MutationCtx, d: Extract<Digest, { kind: 'checks' }>) {
  const places = await connected(ctx, d.installationId, d.repo);
  if (!places.length) return;
  const projects = new Set(places.map((p) => p.project._id));
  for (const number of d.pulls) {
    const { rows } = await takeVisible(
      ctx.db
        .query('githubLinks')
        .withIndex('by_repoId_and_kind_and_number', (q) =>
          q.eq('repoId', d.repo.id).eq('kind', 'pull').eq('number', number),
        ),
      100,
      (l) => projects.has(l.projectId) && (!l.headSha || l.headSha === d.headSha),
    );
    for (const l of rows) {
      // Several check suites report on one commit. One failing is enough to fail it; pending
      // never hides a result already in.
      const checks =
        l.checks === 'failure' || d.checks === 'failure'
          ? 'failure'
          : d.checks === 'pending' && l.checks
            ? l.checks
            : d.checks;
      if (checks !== l.checks) await ctx.db.patch('githubLinks', l._id, { checks });
    }
  }
}

async function onInstallation(ctx: MutationCtx, d: Extract<Digest, { kind: 'installation' }>) {
  const inst = await ctx.db
    .query('githubInstallations')
    .withIndex('by_installationId', (q) => q.eq('installationId', d.installationId))
    .unique();
  if (!inst) return;
  if (d.action !== 'deleted') {
    await ctx.db.patch('githubInstallations', inst._id, { suspended: d.action === 'suspend' });
    return;
  }
  const repos = await ctx.db
    .query('githubRepos')
    .withIndex('by_installationId', (q) => q.eq('installationId', d.installationId))
    .take(500);
  for (const r of repos) await dropRepo(ctx, r._id);
  await ctx.db.delete('githubInstallations', inst._id);
}

async function onReposRemoved(ctx: MutationCtx, d: Extract<Digest, { kind: 'repos' }>) {
  for (const repoId of d.removed) {
    const { rows } = await takeVisible(
      ctx.db.query('githubRepos').withIndex('by_repoId', (q) => q.eq('repoId', repoId)),
      100,
      (r) => r.installationId === d.installationId,
    );
    for (const r of rows) await dropRepo(ctx, r._id);
  }
}

/**
 * One webhook delivery, already checked against the webhook secret and cut down by `digest`
 * (lib/github.ts). A delivery seen before does nothing.
 */
export const ingest = internalMutation({
  // The shape is lib/github.ts's Digest, built by our own code from a signed payload.
  args: { delivery: v.string(), event: v.any() },
  returns: v.null(),
  handler: async (ctx, { delivery, event }) => {
    const d = event as Digest;
    const seen = await ctx.db
      .query('githubDeliveries')
      .withIndex('by_deliveryId', (q) => q.eq('deliveryId', delivery))
      .first();
    if (seen) return null;
    const now = Date.now();
    await ctx.db.insert('githubDeliveries', { deliveryId: delivery, at: now });
    const old = await ctx.db
      .query('githubDeliveries')
      .withIndex('by_at', (q) => q.lt('at', now - WEEK))
      .take(20);
    for (const o of old) await ctx.db.delete('githubDeliveries', o._id);

    if (d.kind === 'pull' || d.kind === 'push') await forwardToReleases(ctx, d);
    if (d.kind === 'pull') await onPull(ctx, d);
    else if (d.kind === 'push') await onPush(ctx, d);
    else if (d.kind === 'release') await onRelease(ctx, d);
    else if (d.kind === 'checks') await onChecks(ctx, d);
    else if (d.kind === 'installation') await onInstallation(ctx, d);
    else if (d.kind === 'repos') await onReposRemoved(ctx, d);
    return null;
  },
});

/* ------------------------------------------------------------------ reading */

const link = v.object({
  _id: v.id('githubLinks'),
  kind: v.union(v.literal('pull'), v.literal('commit'), v.literal('issue')),
  repo: v.string(),
  number: v.optional(v.number()),
  sha: v.optional(v.string()),
  title: v.string(),
  url: v.string(),
  author: v.optional(v.string()),
  state: v.optional(v.union(v.literal('open'), v.literal('draft'), v.literal('closed'), v.literal('merged'))),
  branch: v.optional(v.string()),
  checks: v.optional(v.union(v.literal('pending'), v.literal('success'), v.literal('failure'))),
  at: v.number(),
});

const LINKS_SHOWN = 50;

/** What on GitHub is linked to an issue, newest first: pull requests, commits, and where it was imported from. */
export async function linksOf(ctx: QueryCtx, issueId: Id<'issues'>) {
  const rows = await ctx.db
    .query('githubLinks')
    .withIndex('by_issueId', (q) => q.eq('issueId', issueId))
    .order('desc')
    .take(LINKS_SHOWN);
  return rows
    .map((l) => ({
      _id: l._id,
      kind: l.kind,
      repo: l.repo,
      number: l.number,
      sha: l.sha,
      title: l.title,
      url: l.url,
      author: l.author,
      state: l.state,
      branch: l.branch,
      checks: l.checks,
      at: l.at,
    }))
    .sort((a, b) => b.at - a.at);
}

export const issueLinks = query({
  args: { issueId: v.id('issues') },
  returns: v.array(link),
  handler: async (ctx, { issueId }) => {
    const issue = await ctx.db.get('issues', issueId);
    const r = issue ? await readable(ctx, issue.projectId) : null;
    if (!issue || !r || !(await r.ac.open(issue.folderId))) return [];
    return await linksOf(ctx, issueId);
  },
});

const entryOut = v.object({
  _id: v.id('changelogEntries'),
  repo: v.string(),
  tag: v.string(),
  name: v.string(),
  notes: v.string(),
  url: v.string(),
  author: v.optional(v.string()),
  prerelease: v.boolean(),
  publishedAt: v.number(),
  issues: v.array(v.object({ _id: v.id('issues'), key: v.string(), title: v.string(), status: issueStatus })),
});

/** A project's changelog, newest release first, a page at a time. Issues the reader cannot open are left out. */
export const changelog = query({
  args: { projectId: v.id('projects'), paginationOpts: paginationOptsValidator },
  returns: v.object({ page: v.array(entryOut), isDone: v.boolean(), continueCursor: v.string() }),
  handler: async (ctx, { projectId, paginationOpts }) => {
    const r = await readable(ctx, projectId);
    if (!r) return { page: [], isDone: true, continueCursor: '' };
    const res = await ctx.db
      .query('changelogEntries')
      .withIndex('by_projectId_and_publishedAt', (q) => q.eq('projectId', projectId))
      .order('desc')
      .paginate(paginationOpts);
    const page = [];
    for (const e of res.page) {
      const issues = [];
      for (const id of e.issueIds) {
        const issue = await ctx.db.get('issues', id);
        if (!issue || issue.projectId !== projectId || !(await r.ac.open(issue.folderId))) continue;
        issues.push({
          _id: issue._id,
          key: `${r.project.key}-${issue.number}`,
          title: issue.title,
          status: issue.status,
        });
      }
      page.push({
        _id: e._id,
        repo: e.repo,
        tag: e.tag,
        name: e.name,
        notes: e.notes,
        url: e.url,
        author: e.author,
        prerelease: e.prerelease,
        publishedAt: e.publishedAt,
        issues,
      });
    }
    return { page, isDone: res.isDone, continueCursor: res.continueCursor };
  },
});

// A legacy link's first move after the import records the project it was filed in.
async function importedIn(ctx: QueryCtx, link: Doc<'githubLinks'>, projectId: Id<'projects'>, source: string, me: Doc<'members'>) {
  if (link.importSource !== undefined) {
    if (link.importSource !== source) return false;
  } else {
    const { rows: [first] } = await takeVisible(ctx.db.query('issueMoves')
      .withIndex('by_issueId', (q) => q.eq('issueId', link.issueId).gt('_creationTime', link._creationTime)),
      1, (move) => move.workspaceId === link.workspaceId);
    if ((first?.projectId ?? link.projectId) !== projectId) return false;
  }
  const issue = await ctx.db.get('issues', link.issueId);
  return !!issue && issue.workspaceId === link.workspaceId && await access(ctx, me).can(issue, 'issues', 'view');
}
