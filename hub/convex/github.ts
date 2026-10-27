import { v } from 'convex/values';
import { paginationOptsValidator } from 'convex/server';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { internal } from './_generated/api';
import { issueStatus } from './schema';
import { access, atLeast, fail, isAdmin, liveProject, memberOf, requireMember } from './lib/access';
import { takeVisible } from './lib/scan';
import { dropRepo } from './lib/releaseFeeds';
import { forwardToReleases } from './releaseFeeds';
import { addActivity } from './lib/issueActivity';
import { issueAt } from './lib/issueKeys';
import { hadKey, workspaceProjects } from './lib/projectKeys';
import { createIssue, moveFromGitHub, LABEL_MAX, LABELS_MAX, type GitHubCause } from './issues';
import { githubConfig, gh, hasDoneWhen, installationToken, issueKeys, pullKeys, signState, type Digest, type GitHubRepo } from './lib/github';

/* GitHub in Atlas (docs/github.md): connecting repositories to projects, linking pull requests
   and commits to issues, moving issues along, and the changelog. KRNL OS only reads GitHub. */

const WEEK = 7 * 24 * 60 * 60_000;
const STATE_TTL = 60 * 60_000;
const REPOS_PER_PROJECT = 20;

/** A project the signed-in member may connect repositories to: owners and admins. */
async function managed(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await liveProject(ctx, projectId);
  if (!project) fail('not_found', 'No such project');
  const me = await requireMember(ctx, project.workspaceId);
  if (!isAdmin(me)) fail('forbidden', 'Only an owner or admin can connect GitHub');
  return { project, me };
}

/** A project whose issues the signed-in member can see, or null. */
async function readable(ctx: QueryCtx, projectId: Id<'projects'>) {
  const project = await ctx.db.get('projects', projectId);
  if (!project) return null;
  const me = await memberOf(ctx, project.workspaceId);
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

/** What a project has connected, and, for those who manage it, the GitHub accounts Atlas is installed on. */
export const forProject = query({
  args: { projectId: v.id('projects') },
  returns: v.union(
    v.null(),
    v.object({
      configured: v.boolean(),
      canManage: v.boolean(),
      repos: v.array(repoOut),
      installations: v.array(
        v.object({ installationId: v.number(), account: v.string(), accountType: v.string(), suspended: v.boolean() }),
      ),
    }),
  ),
  handler: async (ctx, { projectId }) => {
    const r = await readable(ctx, projectId);
    if (!r) return null;
    const canManage = isAdmin(r.me);
    return {
      configured: githubConfig() !== null,
      canManage,
      repos: (await projectRepos(ctx, projectId)).map((x) => ({
        _id: x._id,
        fullName: x.fullName,
        defaultBranch: x.defaultBranch,
        private: x.private,
        automation: x.automation,
      })),
      installations: canManage
        ? (await installations(ctx, r.project.workspaceId)).map((i) => ({
            installationId: i.installationId,
            account: i.account,
            accountType: i.accountType,
            suspended: i.suspended ?? false,
          }))
        : [],
    };
  },
});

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
      exp: Date.now() + STATE_TTL,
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
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    const workspaceId = ctx.db.normalizeId('workspaces', a.workspaceId);
    const memberId = ctx.db.normalizeId('members', a.memberId);
    const me = memberId ? await ctx.db.get('members', memberId) : null;
    if (!workspaceId || !me || me.workspaceId !== workspaceId || me.removed || !isAdmin(me))
      fail('forbidden', 'Only an owner or admin can connect GitHub');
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
  args: { projectId: v.id('projects') },
  returns: v.object({
    installations: v.array(v.object({ installationId: v.number(), account: v.string() })),
    linked: v.array(v.number()),
  }),
  handler: async (ctx, { projectId }) => {
    const { project } = await managed(ctx, projectId);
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
  handler: async (ctx, { projectId }) => {
    const c = githubConfig();
    if (!c) fail('bad_request', 'GitHub is not set up here yet');
    const m = await ctx.runQuery(internal.github.managedInstallations, { projectId });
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
      const token = await installationToken(c, i.installationId);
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
  },
});

/** Connects a repository to a project, after asking GitHub that the installation can see it. */
export const linkRepo = action({
  args: { projectId: v.id('projects'), installationId: v.number(), repoId: v.number() },
  returns: v.id('githubRepos'),
  handler: async (ctx, { projectId, installationId, repoId }): Promise<Id<'githubRepos'>> => {
    const c = githubConfig();
    if (!c) fail('bad_request', 'GitHub is not set up here yet');
    const m = await ctx.runQuery(internal.github.managedInstallations, { projectId });
    if (!m.installations.some((i) => i.installationId === installationId))
      fail('forbidden', 'That GitHub account is not connected to this workspace');
    const repo = await gh<GitHubRepo>(`/repositories/${repoId}`, await installationToken(c, installationId));
    return await ctx.runMutation(internal.github.saveRepo, {
      projectId,
      installationId,
      repoId: repo.id,
      fullName: repo.full_name,
      defaultBranch: repo.default_branch,
      private: repo.private,
    });
  },
});

export const saveRepo = internalMutation({
  args: {
    projectId: v.id('projects'),
    installationId: v.number(),
    repoId: v.number(),
    fullName: v.string(),
    defaultBranch: v.string(),
    private: v.boolean(),
  },
  returns: v.id('githubRepos'),
  handler: async (ctx, a) => {
    const { project, me } = await managed(ctx, a.projectId);
    const inst = await ctx.db
      .query('githubInstallations')
      .withIndex('by_installationId', (q) => q.eq('installationId', a.installationId))
      .unique();
    if (!inst || inst.workspaceId !== project.workspaceId)
      fail('forbidden', 'That GitHub account is not connected to this workspace');
    const repos = await projectRepos(ctx, a.projectId);
    const had = repos.find((r) => r.repoId === a.repoId);
    if (had) return had._id;
    if (repos.length >= REPOS_PER_PROJECT)
      fail('bad_request', `A project can have at most ${REPOS_PER_PROJECT} repositories`);
    return await ctx.db.insert('githubRepos', {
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
  },
});

async function managedRepo(ctx: QueryCtx, id: Id<'githubRepos'>) {
  const repo = await ctx.db.get('githubRepos', id);
  if (!repo) fail('not_found', 'That repository is not connected');
  const { me } = await managed(ctx, repo.projectId);
  return { repo, me };
}

/** Disconnects a repository. What it already linked stays, as a record of the work. */
export const unlinkRepo = mutation({
  args: { id: v.id('githubRepos') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    await managedRepo(ctx, id);
    await dropRepo(ctx, id);
    return null;
  },
});

export const setAutomation = mutation({
  args: { id: v.id('githubRepos'), automation: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { id, automation }) => {
    await managedRepo(ctx, id);
    await ctx.db.patch('githubRepos', id, { automation });
    return null;
  },
});

/* ------------------------------------------------------------------ import */

export const importTarget = internalQuery({
  args: { id: v.id('githubRepos') },
  returns: v.object({ installationId: v.number(), fullName: v.string() }),
  handler: async (ctx, { id }) => {
    const { repo } = await managedRepo(ctx, id);
    return { installationId: repo.installationId, fullName: repo.fullName };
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
  handler: async (ctx, { id }) => {
    const c = githubConfig();
    if (!c) fail('bad_request', 'GitHub is not set up here yet');
    const t = await ctx.runQuery(internal.github.importTarget, { id });
    const token = await installationToken(c, t.installationId);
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
        const r = await ctx.runMutation(internal.github.importBatch, { id, issues });
        created += r.created;
        skipped += r.skipped;
      }
      if (rows.length < 100) break;
      if (page === IMPORT_PAGES) more = true;
    }
    return { created, skipped, more };
  },
});

export const importBatch = internalMutation({
  args: { id: v.id('githubRepos'), issues: v.array(imported) },
  returns: v.object({ created: v.number(), skipped: v.number() }),
  handler: async (ctx, { id, issues }) => {
    const { repo, me } = await managedRepo(ctx, id);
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
        (l) => l.projectId === repo.projectId,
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
const EARLY = new Set(['backlog', 'todo']);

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

async function onPull(ctx: MutationCtx, d: Extract<Digest, { kind: 'pull' }>) {
  const places = await connected(ctx, d.installationId, d.repo);
  if (!places.length) return;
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
    async (e) => !!(await liveProject(ctx, e.projectId)),
  );
  if (d.action === 'deleted') {
    for (const e of entries) await ctx.db.delete('changelogEntries', e._id);
    return;
  }
  if (d.action === 'edited') {
    for (const e of entries)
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
    if (already.has(project._id)) continue;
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
