// KOB-12: one workspace must never see or change another's data.
//
// This calls EVERY public query, mutation and action, found from the functions themselves (`isPublic` on
// each export of `server/modules.ts`, not a list kept by hand), as someone who is not in workspace A, with
// the ids of workspace A, and checks three things for each:
//
//   1. nothing of A's comes back, and nothing of A's changes, appears or goes to the network;
//   2. the call was turned away by an access check (forbidden, unauthorized), or it answered and A's own
//      owner gets a real answer to the same call, so the empty one was the check at work and not a miss;
//   3. anything else needs an entry in EXPECTED with the reason it is safe.
//
// A new public function is covered the day it exists. If it leaks, this fails with its name.
// The callers are Bob (the owner of workspace B), Carol (signed in, in no workspace) and nobody.
import postgres from 'postgres';
import { anyApi } from 'convex/server';
import { afterEach, expect, test, vi } from 'vitest';
import { appModules } from '../server/modules';
import { recordUpload } from '../server/engine/runtime';
import type { Id } from '../convex/_generated/dataModel';
import { setup, signIn } from './setup';

/** A word in every text field of workspace A's data, so any copy of it in an answer is plain to see. */
const CANARY = 'ZX9TENANTA';
/** A word that A's titles also hold and that callers use as a search or filter text, so a search finds something to refuse. */
const FIND = 'ZX9FINDA';
/** The what changed? product workspace A's project links. */
const FEED_PRODUCT = 'product-a';

type Validator = {
  type: string;
  value?: unknown;
  tableName?: string;
};
type Kind = 'query' | 'mutation' | 'action';
type PublicFunction = { path: string; kind: Kind; args: Validator };
type Pool = Record<string, string>;

/** Every public function the app has, read from the modules the server itself loads. */
async function publicFunctions(modules: Record<string, () => Promise<Record<string, unknown>>>) {
  const out: PublicFunction[] = [];
  for (const [name, load] of Object.entries(modules)) {
    for (const [fn, f] of Object.entries(await load())) {
      const exported = f as {
        isPublic?: boolean;
        isQuery?: boolean;
        isMutation?: boolean;
        isAction?: boolean;
        exportArgs?: () => string;
      };
      if (!exported?.isPublic) continue;
      const kind: Kind | null = exported.isQuery
        ? 'query'
        : exported.isMutation
          ? 'mutation'
          : exported.isAction
            ? 'action'
            : null;
      if (!kind) continue;
      out.push({
        path: `${name}:${fn}`,
        kind,
        args: exported.exportArgs ? (JSON.parse(exported.exportArgs()) as Validator) : { type: 'any' },
      });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const hasId = (v: Validator): boolean =>
  v.type === 'id' ||
  (v.type === 'array' && hasId(v.value as Validator)) ||
  (v.type === 'union' && (v.value as Validator[]).some(hasId));

/**
 * A value for a validator. Ids are workspace A's (`pool` holds one per table); everything else is the
 * plainest value that passes. Optional fields are left out unless they point at a row, which is where the checks are.
 */
export function sample(v: Validator, pool: Pool, field = ''): unknown {
  switch (v.type) {
    case 'id':
      return pool[v.tableName!];
    case 'string':
      // An id can travel as a plain string; the document editor's `id` is one.
      return /(^|[a-z])id$/i.test(field) ? pool.docs : FIND;
    case 'number':
    case 'float64':
    case 'int64':
      return 1;
    case 'boolean':
      return true;
    case 'null':
      return null;
    case 'literal':
      return v.value;
    case 'array':
      return [sample(v.value as Validator, pool, field)];
    case 'record':
      return {};
    case 'union': {
      if (field === 'cursor') return null;
      const members = v.value as Validator[];
      return sample(members.find((m) => m.type !== 'null') ?? members[0], pool, field);
    }
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [key, f] of Object.entries(v.value as Record<string, { fieldType: Validator; optional: boolean }>))
        if (!f.optional || hasId(f.fieldType)) out[key] = sample(f.fieldType, pool, key);
      return out;
    }
    default:
      return {};
  }
}

/**
 * Functions whose arguments cannot be made from their shape alone, because they look at the content before
 * they look at who is asking. Each says which arguments to change so the call gets past that and on to the
 * access check; the rest are made from the shape as usual.
 */
const ARGS: Record<string, { why: string; args: (pool: Pool) => Record<string, unknown> }> = {
  'boards:history': {
    why: "wants a time after the board's changes",
    args: (p) => ({ boardId: p.boards, at: Number.MAX_SAFE_INTEGER }),
  },
  'databases:optionUsage': {
    why: 'wants a choice property',
    args: (p) => ({ databaseId: p.databases, propertyId: 'status' }),
  },
  'devmode:connect': {
    why: 'wants an origin the site lists',
    args: (p) => ({ siteId: p.sites, origin: 'https://a.example.com' }),
  },
  'docs:write': {
    why: 'wants the revision it replaces',
    args: (p) => ({ docId: p.docs, markdown: 'x', expectedRevision: 1 }),
  },
  'exports:page': {
    why: 'wants a table an export carries',
    args: (p) => ({ workspaceId: p.workspaces, table: 'messages' }),
  },
  'exports:personalPage': { why: 'wants a table a personal export carries', args: () => ({ table: 'messages' }) },
  'folders:file': {
    why: 'wants a kind that matches the id',
    args: (p) => ({ kind: 'doc', id: p.docs, folderId: p.folders }),
  },
  'history:facets': { why: 'filters by a project name', args: () => ({ project: CANARY }) },
  'history:mapItems': { why: 'takes a project name that exists', args: () => ({ project: CANARY }) },
  'historyWeb:importedCounts': { why: 'takes the tool a session came from', args: () => ({ source: 'claude' }) },
  'knowledge:importDocument': { why: 'wants exactly one of markdown or blocks', args: () => ({ markdown: FIND }) },
  'presence:room': { why: 'takes a workspace id as the room name', args: (p) => ({ roomId: p.workspaces }) },
  'releaseFeeds:list': {
    why: 'wants a product the project links',
    args: (p) => ({ projectId: p.projects, productId: FEED_PRODUCT }),
  },
  'releaseFeeds:set': {
    why: 'wants a product the project links',
    args: (p) => ({ projectId: p.projects, productId: FEED_PRODUCT, githubRepoId: p.githubRepos, mode: 'pushes' }),
  },
  'releaseFeeds:retry': {
    why: 'wants a repository that sends to a product the project links',
    args: (p) => ({ projectId: p.projects, productId: FEED_PRODUCT, githubRepoId: p.githubRepos }),
  },
};

/** What a call left behind or brought back, for `judge`. */
export type Outcome = {
  path: string;
  kind: Kind;
  /** The error code that turned it away, or null if it answered. */
  refused: string | null;
  message: string;
  /** What of A's the answer carries, if any, apart from what the caller handed in. */
  leak: string | null;
  /** Whether the answer holds anything of A's at all, or a count above zero. For A's own owner, that the call reached data. */
  real: boolean;
  changed: string[];
  wrote: string[];
  network: number;
};

const ACCESS = new Set(['forbidden', 'unauthorized', 'unauthenticated']);

/**
 * Public on purpose, or safe for a reason this test cannot see from outside. Never an excuse for a leak:
 * it only stands in for the proof in rule 2.
 */
const EXPECTED: Record<string, { why: string; refused?: RegExp }> = {
  'devmode:signing': {
    why: 'says whether this server can sign dev mode passes; takes no id, and the key set it reflects is public anyway (/.well-known/devmode-jwks.json)',
  },
  'devmode:connectInfo': { why: "describes the caller's own dev mode connection and takes no id" },
  'history:clear': { why: "clears the caller's own history only; the sweep checks that A's rows are untouched" },
  'history:watcher': {
    why: "says whether the caller's own history watcher is on; takes no id and reads only the caller's user row",
  },
  'historyWeb:ingestMine': { why: "writes the caller's own history; the sweep checks that nothing lands in A's" },
  'linkPreview:fetchPreview': {
    why: "checks the board first and throws a plain error when it is not the caller's; the sweep checks that the network is never reached",
    refused: /Board not available/,
  },
  'mcpOAuth:inspect': {
    why: "takes the client id an app was given when it registered; shows that app's own request, no workspace data",
  },
  'mcpOAuth:revokeMany': {
    why: "revokes the caller's own MCP connections only; one that is not theirs is skipped as gone, and the sweep checks that A's are untouched",
  },
  'rooms:enter': { why: 'a room code is the secret; a made-up one opens nothing' },
  'accountDeletion:cancel': { why: "cancels the caller's own account deletion; takes no id" },
  'accountDeletion:schedule': { why: "deletes the caller's own account only, once they type its email; takes no id" },
  'users:acceptTerms': { why: "records the Terms on the caller's own user row; takes no id" },
  'users:ensure': { why: "makes or finds the caller's own user row" },
  'users:rename': { why: "renames the caller's own user row" },
  'workspaces:create': { why: 'the caller makes a workspace of their own' },
  'issueBulk:job': { why: 'a job is counts alone, with nothing of A to find in them; only the person who started it reads it' },
};

/** Why a call is not good enough: it leaked, changed A, or did not show that an access check turned it away. Empty means fine. */
export function judge(o: Outcome, control: Outcome | undefined, excused?: Set<string>): string[] {
  const problems: string[] = [];
  if (o.leak) problems.push(`answered with ${o.leak}`);
  for (const c of o.changed) problems.push(`changed ${c}`);
  for (const w of o.wrote) problems.push(`wrote ${w}`);
  if (o.network) problems.push('went to the network');
  if (problems.length) return problems;
  const proven = o.refused ? ACCESS.has(o.refused) : o.kind === 'query' && !!control?.real;
  if (proven) return [];
  const excuse = EXPECTED[o.path];
  if (excuse && (!excuse.refused || excuse.refused.test(o.message))) {
    excused?.add(o.path);
    return [];
  }
  problems.push(
    o.refused
      ? `was turned away for another reason (${o.refused}: ${o.message}), so its access check never ran`
      : o.kind === 'query'
        ? "answered with nothing, and A's own owner gets nothing from it either, so the call never reached the data"
        : `is a ${o.kind} that succeeds for someone outside A, and nothing shows that is safe`,
  );
  return problems;
}

/** Whether text carries A's word or one of A's ids that the caller did not hand in. */
export function carries(text: string, ids: Iterable<string>, handedIn: string): string | null {
  if (text.includes(CANARY)) return `the word ${CANARY}`;
  for (const id of ids) if (text.includes(id) && !handedIn.includes(id)) return `the id ${id}`;
  return null;
}

const json = (value: unknown) =>
  JSON.stringify(value, (_, x: unknown) => (typeof x === 'bigint' ? String(x) : x)) ?? 'null';

async function seed() {
  const t = setup();
  const { api } = await import('../convex/_generated/api');
  const alice = await signIn(t, `Alice ${CANARY}`);
  const workspaceId = await alice.mutation(api.workspaces.create, { name: `Workspace ${CANARY}` });
  const projectId = await alice.mutation(api.projects.create, { workspaceId, name: `Project ${CANARY} ${FIND}` });
  const hostId = (await alice.query(api.members.list, { workspaceId })).find(
    (m: { member: { kind: string } }) => m.member.kind === 'human',
  )!.member._id;
  const folderId = await alice.mutation(api.folders.create, { projectId, name: `Folder ${CANARY}` });
  const channelId = await alice.mutation(api.channels.create, {
    workspaceId,
    projectId,
    name: `chan-${CANARY.toLowerCase()}`,
    topic: CANARY,
  });
  const messageId = await alice.mutation(api.messages.send, { channelId, body: `Message ${CANARY} ${FIND}` });
  const issue = await alice.mutation(api.issues.create, {
    projectId,
    title: `Issue ${CANARY} ${FIND}`,
    description: `Details ${CANARY}`,
    assigneeId: hostId,
  });
  await alice.mutation(api.issues.update, { issueId: issue.id, description: `Revised ${CANARY}` });
  await alice.mutation(api.issues.comment, { issueId: issue.id, body: `Comment ${CANARY}` });
  // A sub-issue and an issue it could sit under instead (KOB-127), so issues:children and issues:parentChoices have rows.
  await alice.mutation(api.issues.create, { projectId, title: `Sub-issue ${CANARY}`, parentId: issue.id });
  await alice.mutation(api.issues.create, { projectId, title: `Another ${CANARY}` });
  // A review round with two findings, so promoting either is a real call (KOB-125).
  await alice.mutation(api.reviews.add, {
    issueId: issue.id,
    reviewer: `Reviewer ${CANARY}`,
    verdict: 'changes',
    findings: [
      { text: `Finding ${CANARY}`, blocking: true },
      { text: `Note ${CANARY}`, blocking: false },
    ],
  });
  const reviewId = (await alice.query(api.reviews.list, { issueId: issue.id }))!.rounds[0]._id;
  await alice.mutation(api.issueViews.save, {
    projectId,
    name: `View ${CANARY}`,
    view: {
      q: CANARY,
      who: 'all',
      folder: 'all',
      pins: false,
      labels: [CANARY.toLowerCase()],
      priorities: [2],
      statuses: ['todo'],
      sort: { by: 'title', dir: 'asc' },
    },
  });
  const issueViewId = (await alice.query(api.issueViews.list, { projectId }))[0]._id;
  const docId = await alice.mutation(api.docs.create, { workspaceId, projectId, title: `Doc ${CANARY} ${FIND}` });
  await alice.mutation(api.folders.file, { kind: 'doc', id: docId, folderId });
  const boardId = await alice.mutation(api.boards.create, { workspaceId, projectId, name: `Board ${CANARY}` });
  // Archived, so a project's Archive page has a board of A's to keep from others (KOB-35).
  const archivedBoard = await alice.mutation(api.boards.create, {
    workspaceId,
    projectId,
    name: `Archived board ${CANARY}`,
  });
  await alice.mutation(api.boards.update, { boardId: archivedBoard, archived: true });
  const databaseId = await alice.mutation(api.databases.create, {
    workspaceId,
    projectId,
    name: `Database ${CANARY}`,
    properties: [
      { id: 'title', name: `Name ${CANARY}`, type: 'title' },
      { id: 'email', name: 'Email', type: 'email' },
      {
        id: 'status',
        name: 'Status',
        type: 'select',
        settings: { options: [{ id: 'new', name: CANARY, color: 'blue' }] },
      },
    ],
  });
  await alice.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: `Row ${CANARY}`, email: 'a@example.com', status: 'new' }],
  });
  const rowId = (await alice.query(api.databases.view, { databaseId, request: {} })).rows[0]._id;
  await alice.mutation(api.databasePages.comment, { databaseId, rowId, body: `Comment ${CANARY}` });
  await alice.mutation(api.databases.saveView, { databaseId, name: `View ${CANARY}`, type: 'table', config: {} });
  await alice.mutation(api.databaseTemplates.save, {
    databaseId,
    name: `Template ${CANARY}`,
    values: { title: CANARY },
  });
  const formId = await alice.mutation(api.databaseForms.save, {
    databaseId,
    name: `Form ${CANARY}`,
    fields: [{ propertyId: 'title', label: `Question ${CANARY}`, help: '', required: true }],
    defaults: {},
    thankYou: CANARY,
  });
  await alice.mutation(api.databaseForms.publish, { databaseId, formId, enabled: true });
  const importId = await alice.mutation(api.databaseImports.start, {
    databaseId,
    batchId: `import-${CANARY}`,
    total: 1,
    columns: ['title'],
    newProperties: [],
  });
  const bulkJobId = await alice.mutation(api.issueBulk.start, { workspaceId, issueIds: [issue.id], priority: 2 });
  const key = await alice.mutation(api.keys.create, { workspaceId, label: `Device ${CANARY}` });
  const pairing = await alice.mutation(api.keys.startPairing, { workspaceId, label: `Pairing ${CANARY}` });
  const room = await alice.mutation(api.rooms.createCode, { workspaceId, projectId });
  const siteId = await alice.mutation(api.devmode.saveSite, {
    projectId,
    name: `Site ${CANARY}`,
    origins: ['https://a.example.com'],
  });
  // What the public functions cannot make: rows that other parts of the app write.
  const extra = await t.run(async (ctx) => {
    const me = (await ctx.db.get('members', hostId))!;
    const userId = me.userId!;
    const deviceId = await ctx.db.insert('members', {
      workspaceId,
      name: `Device agent ${CANARY}`,
      kind: 'agent',
      role: 'member',
      agent: { runtime: 'local', createdBy: hostId, keyId: key.id },
    });
    const namedId = await ctx.db.insert('members', {
      workspaceId,
      name: `Named agent ${CANARY}`,
      kind: 'agent',
      role: 'member',
      agent: { runtime: 'local', createdBy: hostId, hostId: deviceId, keyId: key.id },
    });
    // A Claude Code session on A's device, listed only to the device's owner (KOB-13).
    await ctx.db.insert('liveSessions', {
      workspaceId,
      agentId: deviceId,
      keyId: key.id,
      ownerId: hostId,
      cli: 'claude',
      cliSessionId: '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40',
      handle: '7f3a',
      cwd: `folder-${CANARY}`,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
    });
    // Archived, so the Agents page's Archived list has something of A's to keep from others (KOB-3).
    await ctx.db.insert('members', {
      workspaceId,
      name: `Archived agent ${CANARY}`,
      kind: 'agent',
      role: 'member',
      agent: { runtime: 'local', createdBy: hostId, keyId: key.id },
      archivedAt: Date.now(),
      archivedBy: hostId,
    });
    const stored = async (name: string) =>
      (await recordUpload({
        path: name,
        store: 'postgres',
        key: name,
        workspaceId,
        owner: hostId,
        size: 3,
        sha256: 'test',
        contentType: 'image/png',
      })) as Id<'_storage'>;
    const storageId = await stored(`file-${CANARY}`);
    await ctx.db.insert('docMedia', {
      workspaceId,
      docId,
      storageId,
      createdBy: hostId,
      name: `Attachment ${CANARY}.png`,
      contentType: 'image/png',
      size: 3,
    });
    await ctx.db.insert('boardMedia', { boardId, name: `${CANARY}.png`, storageId: await stored(`board-${CANARY}`) });
    await ctx.db.insert('boardOps', { boardId, hid: 'h1', by: hostId, label: `Op ${CANARY}`, op: '{}', inv: '{}' });
    await ctx.db.insert('boardComments', { workspaceId, boardId, cardId: 'c1', body: `Comment ${CANARY}`, by: hostId });
    await ctx.db.insert('pins', {
      workspaceId,
      projectId,
      siteId,
      issueId: issue.id,
      createdBy: hostId,
      origin: 'https://a.example.com',
      route: '/',
      url: 'https://a.example.com/',
      target: { tag: 'button', css: [], rect: { x: 0, y: 0, w: 1, h: 1 }, point: { x: 0, y: 0 } },
      page: { title: `Page ${CANARY}`, viewport: { w: 1, h: 1, dpr: 1 }, scrollY: 0, userAgent: 'test' },
      evidence: { console: [], network: [], steps: [] },
    });
    await ctx.db.insert('githubLinks', {
      workspaceId,
      projectId,
      issueId: issue.id,
      repoId: 1,
      repo: 'a/b',
      kind: 'pull',
      number: 1,
      title: `Pull ${CANARY}`,
      url: 'https://github.com/a/b/pull/1',
      at: 1,
    });
    await ctx.db.insert('changelogEntries', {
      workspaceId,
      projectId,
      repoId: 1,
      repo: 'a/b',
      releaseId: 1,
      tag: 'v1',
      name: `Release ${CANARY}`,
      notes: CANARY,
      url: 'https://github.com/a/b/releases/1',
      prerelease: false,
      publishedAt: 1,
      issueIds: [],
    });
    const githubRepoId = await ctx.db.insert('githubRepos', {
      workspaceId,
      projectId,
      installationId: 1,
      repoId: 1,
      fullName: `a/${CANARY}`,
      defaultBranch: 'main',
      private: true,
      automation: false,
      addedBy: hostId,
    });
    // What a repository no project is connected to named, and what connecting one found (KOB-128).
    const githubStrayId = await ctx.db.insert('githubStrays', {
      workspaceId,
      projectId,
      installationId: 1,
      repoId: 2,
      repo: `a/${CANARY}`,
      number: 2,
      url: 'https://github.com/a/b/pull/2',
      key: 'A-1',
      at: 1,
    });
    const githubProposalId = await ctx.db.insert('githubProposals', {
      workspaceId,
      projectId,
      issueId: issue.id,
      repoId: 1,
      repo: 'a/b',
      number: 3,
      url: 'https://github.com/a/b/pull/3',
      title: `Pull ${CANARY}`,
      mergedAt: 1,
    });
    // The rules people write for a workspace and for one project (KOB-124).
    for (const where of [{}, { projectId }])
      await ctx.db.insert('workingRules', {
        workspaceId,
        ...where,
        text: `Rules ${CANARY}`,
        revision: 1,
        updatedBy: hostId,
        updatedAt: 1,
      });
    // A linked what changed? product and what the repository sends it (KOB-44). The credential is not a real seal.
    await ctx.db.patch('projects', projectId, {
      whatChanged: [
        {
          origin: 'https://changes.example',
          productId: FEED_PRODUCT,
          credential: 'not-sealed',
          tokenId: 'token',
          workspaceId: 'workspace',
          name: `Product ${CANARY}`,
          slug: 'product',
        },
      ],
    });
    await ctx.db.insert('releaseFeeds', {
      workspaceId,
      projectId,
      productId: FEED_PRODUCT,
      githubRepoId,
      repoId: 1,
      mode: 'pulls',
      addedBy: hostId,
    });
    const mcpGrantId = await ctx.db.insert('mcpGrants', {
      clientId: `client-${CANARY}`,
      userId,
      memberId: hostId,
      workspaceId,
      scope: 'write',
      resource: 'https://os.example.com/api/mcp',
      createdAt: Date.now(),
    });
    const historySessionId = await ctx.db.insert('historySessions', {
      userId,
      source: 'claude',
      sourceId: `session-${CANARY}`,
      title: `Session ${CANARY}`,
      project: CANARY,
      startedAt: 1,
      endedAt: 2,
      messageCount: 1,
      searchText: `Session ${CANARY} ${FIND}`,
    });
    await ctx.db.insert('historyNodes', {
      userId,
      sessionId: historySessionId,
      title: `Session ${CANARY}`,
      project: CANARY,
      source: 'claude',
      topic: CANARY,
      kind: CANARY,
      outcome: CANARY,
      endedAt: 2,
      messages: 1,
    });
    await ctx.db.insert('historyItems', {
      userId,
      sessionId: historySessionId,
      type: 'decision',
      seq: 0,
      text: `Decision ${CANARY}`,
      project: CANARY,
      at: 1,
    });
    await ctx.db.insert('historyMessages', {
      userId,
      sessionId: historySessionId,
      seq: 0,
      role: 'user',
      at: 1,
      text: `Hello ${CANARY} ${FIND}`,
      project: CANARY,
      source: 'claude',
    });
    const runId = await ctx.db.insert('runs', {
      workspaceId,
      agentId: namedId,
      requestedBy: hostId,
      prompt: `Prompt ${CANARY}`,
      status: 'queued',
      deviceKeyId: key.id,
      issueId: issue.id,
      expiresAt: Date.now() + 3_600_000,
    });
    // A claimed run that still holds its device, so the list of holds has something of A's to keep back (KOB-434).
    await ctx.db.insert('runs', {
      workspaceId,
      agentId: namedId,
      requestedBy: hostId,
      prompt: `Prompt ${CANARY}`,
      status: 'cancelled',
      deviceKeyId: key.id,
      expiresAt: Date.now() + 3_600_000,
    });
    await ctx.db.patch('issues', issue.id, {
      workQueue: {
        dependsOn: [],
        reviewerId: hostId,
        budgetMinutes: 30,
        maxAttempts: 2,
        attempts: 0,
        revision: 1,
        state: 'queued',
      },
    });
    const notificationId = await ctx.db.insert('notifications', {
      workspaceId,
      recipientId: hostId,
      kind: 'mention',
      title: `Notice ${CANARY}`,
      issueId: issue.id,
    });
    // The inbox's own state: a response to a form, and one item put away. A snooze is the owner's alone.
    await ctx.db.insert('notifications', {
      workspaceId,
      recipientId: hostId,
      kind: 'form_response',
      title: `New response to Form ${CANARY}`,
      docId,
    });
    await ctx.db.insert('notifications', {
      workspaceId,
      recipientId: hostId,
      kind: 'mention',
      title: `Asleep ${CANARY}`,
      issueId: issue.id,
      snoozedUntil: Date.now() + 86_400_000,
    });
    // An open question waits on the owner, so inbox:waitingCount has something to count.
    await ctx.db.insert('notifications', {
      workspaceId,
      recipientId: hostId,
      kind: 'question',
      title: `Question ${CANARY}`,
      messageId,
      channelId,
    });
    return {
      deviceId,
      namedId,
      storageId,
      githubRepoId,
      githubStrayId,
      githubProposalId,
      mcpGrantId,
      historySessionId,
      runId,
      notificationId,
    };
  });
  const pool: Pool = {
    workspaces: workspaceId,
    projects: projectId,
    folders: folderId,
    channels: channelId,
    messages: messageId,
    issues: issue.id,
    issueViews: issueViewId,
    reviews: reviewId,
    docs: docId,
    boards: boardId,
    databases: databaseId,
    databaseRows: rowId,
    databaseForms: formId,
    databaseImports: importId,
    issueBulkJobs: bulkJobId,
    apiKeys: key.id,
    pairings: pairing.pairingId,
    roomCodes: room.id,
    sites: siteId,
    members: extra.namedId,
    _storage: extra.storageId,
    githubRepos: extra.githubRepoId,
    githubStrays: extra.githubStrayId,
    githubProposals: extra.githubProposalId,
    mcpGrants: extra.mcpGrantId,
    historySessions: extra.historySessionId,
    runs: extra.runId,
    notifications: extra.notificationId,
  };
  const first = async <T extends { _id: string }>(rows: Promise<T[]>, keep: (r: T) => boolean = () => true) =>
    (await rows).find(keep)!._id;
  pool.databaseViews = await first(
    t.run((ctx) => ctx.db.query('databaseViews').collect()),
    (v) => v.name.includes(CANARY),
  );
  pool.databaseTemplates = await first(t.run((ctx) => ctx.db.query('databaseTemplates').collect()));
  pool.databaseComments = await first(t.run((ctx) => ctx.db.query('databaseComments').collect()));
  pool.boardComments = await first(t.run((ctx) => ctx.db.query('boardComments').collect()));
  return { t, api, alice, pool };
}

/** Every row of the app's tables, as text, by id. Rate-limit counters change on every call and are left out. */
async function snapshot(db: postgres.Sql, schema: string) {
  const rows = await db.unsafe<{ id: string; tbl: string; doc: string }[]>(
    `select id, tbl, doc::text as doc from ${schema}.documents where (tbl not like 'rateLimiter%' and tbl not like '\\_%' escape '\\') or tbl = '_storage'`,
  );
  return new Map(rows.map((r) => [r.id, `${r.tbl} ${r.doc}`]));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("the sampler gives each validator a value of its shape, with A's ids", () => {
  const pool = { docs: 'doc-a', projects: 'project-a' };
  const field = (fieldType: Validator, optional = false) => ({ fieldType, optional });
  expect(sample({ type: 'object', value: { id: field({ type: 'id', tableName: 'docs' }) } }, pool)).toEqual({
    id: 'doc-a',
  });
  expect(
    sample(
      {
        type: 'object',
        value: {
          name: field({ type: 'string' }),
          note: field({ type: 'string' }, true),
          projectId: field({ type: 'id', tableName: 'projects' }, true),
          ids: field({ type: 'array', value: { type: 'id', tableName: 'docs' } }),
          mode: field({
            type: 'union',
            value: [
              { type: 'literal', value: 'a' },
              { type: 'literal', value: 'b' },
            ],
          }),
          cursor: field({ type: 'union', value: [{ type: 'string' }, { type: 'null' }] }),
        },
      },
      pool,
    ),
  ).toEqual({ name: FIND, projectId: 'project-a', ids: ['doc-a'], mode: 'a', cursor: null });
  expect(sample({ type: 'object', value: { id: field({ type: 'string' }) } }, pool)).toEqual({ id: 'doc-a' });
});

test("an answer is flagged when it carries A's word, or one of A's ids the caller did not send", () => {
  expect(carries(`{"title":"Doc ${CANARY}"}`, [], '')).toContain(CANARY);
  expect(carries('{"_id":"abc123"}', ['abc123', 'zzz'], '{"docId":"zzz"}')).toBe('the id abc123');
  expect(carries('{"_id":"zzz"}', ['abc123', 'zzz'], '{"docId":"zzz"}')).toBeNull();
  expect(carries('{"title":"Mine"}', ['abc123'], '')).toBeNull();
});

test('the judge fails a leak, a write into A, a miss and a silent success, and passes a real refusal', () => {
  const base: Outcome = {
    path: 'x:y',
    kind: 'query',
    refused: null,
    message: '',
    leak: null,
    real: false,
    changed: [],
    wrote: [],
    network: 0,
  };
  const owner: Outcome = { ...base, leak: `the word ${CANARY}`, real: true };
  // A query that hands A's data to an outsider.
  expect(judge({ ...base, leak: `the word ${CANARY}`, real: true }, owner)).toEqual([
    `answered with the word ${CANARY}`,
  ]);
  // A mutation that changes or adds to A, however it answers.
  expect(judge({ ...base, kind: 'mutation', changed: ["a row of A's (docs)"] }, undefined)).toEqual([
    "changed a row of A's (docs)",
  ]);
  expect(judge({ ...base, kind: 'mutation', wrote: ['a row (messages) holding the id abc'] }, undefined)).toHaveLength(
    1,
  );
  expect(judge({ ...base, network: 1 }, owner)).toEqual(['went to the network']);
  // Turned away by an access check: fine.
  for (const refused of ['forbidden', 'unauthorized', 'unauthenticated'])
    expect(judge({ ...base, refused }, undefined)).toEqual([]);
  // Turned away for another reason, so the check was never reached.
  expect(judge({ ...base, refused: 'bad_request', message: 'Invalid cursor' }, owner)[0]).toContain('another reason');
  expect(judge({ ...base, refused: 'not_found' }, owner)).toHaveLength(1);
  // An empty answer counts only when A's owner gets a real one to the same call.
  expect(judge(base, owner)).toEqual([]);
  expect(judge(base, base)[0]).toContain('never reached the data');
  // A pinned excuse covers only the refusal it names.
  const preview = { ...base, kind: 'action' as const, path: 'linkPreview:fetchPreview', refused: 'error' };
  expect(judge({ ...preview, message: 'Board not available' }, undefined)).toEqual([]);
  expect(judge({ ...preview, message: 'Something broke' }, undefined)).toHaveLength(1);
  // A mutation that simply works for an outsider has to be explained.
  expect(judge({ ...base, kind: 'mutation' }, undefined)[0]).toContain('succeeds for someone outside A');
  const excused = new Set<string>();
  expect(judge({ ...base, kind: 'mutation', path: 'users:ensure' }, undefined, excused)).toEqual([]);
  expect([...excused]).toEqual(['users:ensure']);
  // An excuse never covers a leak.
  expect(judge({ ...base, kind: 'mutation', path: 'users:ensure', changed: ['a row'] }, undefined)).toEqual([
    'changed a row',
  ]);
});

/** A word in the name of an agent a guest must never be told about, and in its device. */
const HIDDEN = 'ZX9HIDDENBOT';
/** A word in the standing instructions of the agent a guest is shown: who it is, never how it is set up (KOB-65). */
const BRIEF = 'ZX9STANDINGBRIEF';

// KOB-24: inside one workspace, a guest on one project is shown only the agents let into it. This calls every
// public query as that guest, with the ids of the workspace's rows (and the hidden agent's own), and checks that
// no answer names an agent that does not reach the guest's project, or its device. It finds the queries by
// themselves, so a new one that lists agents is covered the day it exists.
test('no public query tells a guest about an agent that only reaches another project', async () => {
  const t = setup();
  const { api } = await import('../convex/_generated/api');
  const owner = await signIn(t, 'Olive');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  const ops = await owner.mutation(api.projects.create, { workspaceId, name: 'Ops' });
  const perms = { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'view' } as const;
  const key = async (label: string) => (await owner.mutation(api.keys.create, { workspaceId, label })).id;
  const hiddenKey = await key(`Device ${HIDDEN}`);
  const shownKey = await key('Device shown');
  const made = await t.run(async (ctx) => {
    const createdBy = (await ctx.db
      .query('members')
      .withIndex('by_workspaceId_and_kind', (q) => q.eq('workspaceId', workspaceId).eq('kind', 'human'))
      .first())!._id;
    const agent = async (
      name: string,
      keyId: Id<'apiKeys'>,
      grants: (Id<'projects'> | undefined)[],
      instructions?: string,
    ) => {
      const id = await ctx.db.insert('members', {
        workspaceId,
        name,
        kind: 'agent',
        role: 'member',
        agent: { runtime: 'local', createdBy, keyId, instructions },
      });
      for (const projectId of grants) await ctx.db.insert('grants', { workspaceId, memberId: id, projectId, perms });
      return id;
    };
    return {
      // What a device gets when it connects: access to the whole workspace, so to every project.
      wide: await agent(`wide-${HIDDEN}`, hiddenKey, [undefined]),
      elsewhere: await agent(`ops-${HIDDEN}`, hiddenKey, [ops]),
      shown: await agent('vale-bot', shownKey, [vale], `Draft the Vale launch notes. ${BRIEF}`),
    };
  });
  const code = await owner.mutation(api.rooms.createCode, { workspaceId, projectId: vale, perms });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: code.display });

  const pool: Pool = { workspaces: workspaceId, projects: vale, members: made.wide, apiKeys: hiddenKey };
  const channel = (await guest.query(api.workspaces.get, { workspaceId }))!.channels[0];
  pool.channels = channel._id;
  pool.folders = await owner.mutation(api.folders.create, { projectId: vale, name: 'Briefs' });
  pool.issues = (
    await owner.mutation(api.issues.create, { projectId: vale, title: 'Plan', assigneeId: made.shown })
  ).id;
  pool.docs = await owner.mutation(api.docs.create, { workspaceId, projectId: vale, title: 'Plan' });
  pool.boards = await owner.mutation(api.boards.create, { workspaceId, projectId: vale, name: 'Plan' });

  const hidden = [HIDDEN, made.wide, made.elsewhere, hiddenKey, BRIEF];
  const functions = (
    await publicFunctions(appModules as Record<string, () => Promise<Record<string, unknown>>>)
  ).filter((f) => f.kind === 'query');
  expect(functions.length).toBeGreaterThan(50);
  const leaks: string[] = [];
  const answered: string[] = [];
  for (const fn of functions) {
    const args = { ...(sample(fn.args, pool) as Record<string, unknown>), ...ARGS[fn.path]?.args(pool) };
    const handedIn = json(args);
    const ref = fn.path.split(':').reduce((node: any, part) => node[part], anyApi) as never; // eslint-disable-line @typescript-eslint/no-explicit-any
    let text: string;
    try {
      text = json(await guest.query(ref, args));
      answered.push(fn.path);
    } catch {
      continue;
    }
    for (const word of hidden)
      if (text.includes(word) && !handedIn.includes(word)) leaks.push(`${fn.path} answered with ${word}`);
  }
  // The control: the sweep reached the queries that list agents, and the owner is told of the same agents.
  for (const path of [
    'members:list',
    'members:mentionable',
    'members:ofProject',
    'runLimits:availability',
    'runLimits:devices',
    'issues:assignable',
  ])
    expect(answered, path).toContain(path);
  expect(json(await owner.query(api.members.list, { workspaceId }))).toContain(HIDDEN);
  expect(json(await owner.query(api.runLimits.devices, { workspaceId }))).toContain(HIDDEN);
  expect(json(await owner.query(api.members.list, { workspaceId }))).toContain(BRIEF);
  // The guest is told of the agent let into Vale, and of nothing else.
  expect(json(await guest.query(api.members.list, { workspaceId }))).toContain('vale-bot');
  expect(
    leaks,
    `queries that tell a guest about agents outside their project, or how an agent is set up:\n${leaks.join('\n')}\n`,
  ).toEqual([]);
}, 120_000);

/** A word in every secret part of a project's what changed? link: the sealed token, its id and its workspace. */
const SEALED = 'ZX9SEALEDLINK';

// KOB-67: a project's what changed? link holds a sealed product token. No public query hands any of it to a
// browser, not even to the owner, who manages the link: the Releases page asks `whatChanged.status`, which says only
// whether there is a link and to which product. Like the sweep above, it finds the queries by themselves.
test('no public query hands anyone the sealed what changed? link of a project', async () => {
  const t = setup();
  const { api } = await import('../convex/_generated/api');
  const owner = await signIn(t, 'Olive');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Studio' });
  const vale = await owner.mutation(api.projects.create, { workspaceId, name: 'Vale' });
  // Two products, as a project can link several (KOB-43).
  const link = (productId: string) => ({
    origin: 'https://changes.example',
    productId,
    credential: `${SEALED}-credential`,
    tokenId: `${SEALED}-token`,
    workspaceId: `${SEALED}-workspace`,
    name: 'Vale',
    slug: 'vale',
  });
  await t.run((ctx) => ctx.db.patch('projects', vale, { whatChanged: [link('product-vale'), link('product-dale')] }));

  const pool: Pool = { workspaces: workspaceId, projects: vale };
  pool.channels = (await owner.query(api.workspaces.get, { workspaceId }))!.channels[0]._id;
  pool.issues = (await owner.mutation(api.issues.create, { projectId: vale, title: 'Plan' })).id;
  pool.docs = await owner.mutation(api.docs.create, { workspaceId, projectId: vale, title: 'Plan' });
  pool.boards = await owner.mutation(api.boards.create, { workspaceId, projectId: vale, name: 'Plan' });

  const functions = (
    await publicFunctions(appModules as Record<string, () => Promise<Record<string, unknown>>>)
  ).filter((f) => f.kind === 'query');
  const leaks: string[] = [];
  const answered: string[] = [];
  for (const fn of functions) {
    const args = { ...(sample(fn.args, pool) as Record<string, unknown>), ...ARGS[fn.path]?.args(pool) };
    const ref = fn.path.split(':').reduce((node: any, part) => node[part], anyApi) as never; // eslint-disable-line @typescript-eslint/no-explicit-any
    let text: string;
    try {
      text = json(await owner.query(ref, args));
      answered.push(fn.path);
    } catch {
      continue;
    }
    if (text.includes(SEALED)) leaks.push(fn.path);
  }
  // The control: the sweep reached the queries that hand out projects, and the owner is still told of the link.
  for (const path of ['workspaces:get', 'projects:list', 'whatChanged:status'])
    if (functions.some((f) => f.path === path)) expect(answered, path).toContain(path);
  expect(await owner.query(api.whatChanged.status, { projectId: vale })).toMatchObject({
    linked: true,
    products: [{ productId: 'product-vale' }, { productId: 'product-dale' }],
  });
  expect(leaks, `public queries that hand out a project's sealed what changed? link:\n${leaks.join('\n')}\n`).toEqual(
    [],
  );
}, 120_000);

test('every public function refuses or comes back empty for someone outside workspace A, and changes nothing of its', async () => {
  const { t, api, alice, pool } = await seed();
  const db = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', {
    max: 1,
    prepare: false,
    onnotice: () => {},
  });
  // GitHub looks configured, so its functions get as far as asking who is calling. The network is closed.
  for (const name of ['APP_ID', 'APP_SLUG', 'APP_PRIVATE_KEY', 'APP_CLIENT_ID', 'APP_CLIENT_SECRET'])
    vi.stubEnv(`GITHUB_${name}`, 'x');
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', 'x');
  let network = 0;
  vi.stubGlobal('fetch', () => {
    network++;
    return Promise.reject(new Error('the network is closed in this test'));
  });
  try {
    const functions = await publicFunctions(appModules as Record<string, () => Promise<Record<string, unknown>>>);
    expect(functions.length).toBeGreaterThan(150);
    for (const path of [...Object.keys(ARGS), ...Object.keys(EXPECTED)])
      expect(
        functions.map((f) => f.path),
        `${path} is not a public function`,
      ).toContain(path);

    // Everything that exists in A now is A's: ids to look for in answers, and rows to watch.
    const watched = await snapshot(db, t.schema);
    const aIds = [...watched.keys()];
    let known = new Set(watched.keys());

    const sweep = async (who: unknown, only?: Kind) => {
      const outcomes = new Map<string, Outcome>();
      for (const fn of functions) {
        if (only && fn.kind !== only) continue;
        const args = { ...(sample(fn.args, pool) as Record<string, unknown>), ...ARGS[fn.path]?.args(pool) };
        const handedIn = json(args);
        const ref = fn.path.split(':').reduce((node: any, part) => node[part], anyApi) as never; // eslint-disable-line @typescript-eslint/no-explicit-any
        const outcome: Outcome = {
          path: fn.path,
          kind: fn.kind,
          refused: null,
          message: '',
          leak: null,
          real: false,
          changed: [],
          wrote: [],
          network: 0,
        };
        const calls = network;
        try {
          const answer = await (who as any)[fn.kind](ref, args); // eslint-disable-line @typescript-eslint/no-explicit-any
          outcome.leak = carries(json(answer), aIds, handedIn);
          outcome.real = typeof answer === 'number' ? answer > 0 : carries(json(answer), aIds, '') !== null;
        } catch (e) {
          const err = e as { message?: string; data?: { code?: string } };
          outcome.message = String(err?.data ? json(err.data) : err?.message)
            .replace(/\s+/g, ' ')
            .slice(0, 160);
          outcome.refused =
            err?.data?.code ??
            (/ArgumentValidation|Validator error/i.test(String(err?.message)) ? 'invalid_arguments' : 'error');
        }
        outcome.network = network - calls;
        const after = await snapshot(db, t.schema);
        for (const [id, text] of watched) {
          if (!after.has(id)) {
            outcome.changed.push(`a row of A's was deleted (${text.split(' ')[0]})`);
            watched.delete(id);
          } else if (after.get(id) !== text) {
            outcome.changed.push(`a row of A's (${text.split(' ')[0]})`);
            watched.set(id, after.get(id)!);
          }
        }
        for (const [id, text] of after) {
          if (known.has(id) || watched.has(id)) continue;
          const found = carries(text, aIds, handedIn);
          if (found) outcome.wrote.push(`a row (${text.split(' ')[0]}) holding ${found}`);
        }
        known = new Set(after.keys());
        outcomes.set(fn.path, outcome);
      }
      return outcomes;
    };

    // The control: A's own owner makes the same calls and sees A's data, so an empty answer to an outsider means something.
    const control = await sweep(alice, 'query');
    const rich = [...control.values()].filter((o) => o.real).map((o) => o.path);
    for (const path of [
      'docs:get',
      'issues:get',
      'boards:list',
      'databases:get',
      'members:list',
      'keys:list',
      'workspaces:mine',
      'inbox:list',
      'inbox:snoozed',
      'inbox:unreadCount',
      'inbox:waitingCount',
    ])
      expect(rich, path).toContain(path);

    const bob = await signIn(t, 'Bob');
    await bob.mutation(api.workspaces.create, { name: 'Workspace B' });
    const carol = await signIn(t, 'Carol');
    const report: string[] = [];
    const excused = new Set<string>();
    const tally: string[] = [];
    for (const [caller, who] of Object.entries({ bob, carol, nobody: t })) {
      const outcomes = await sweep(who);
      const counts = new Map<string, number>();
      for (const o of outcomes.values()) {
        counts.set(o.refused ?? 'answered', (counts.get(o.refused ?? 'answered') ?? 0) + 1);
        for (const problem of judge(o, control.get(o.path), excused)) report.push(`${caller}: ${o.path} ${problem}`);
      }
      tally.push(`${caller}: ${[...counts].map(([k, n]) => `${k} ${n}`).join(', ')}`);
    }
    if (process.env.TENANT_SUMMARY)
      (await import('node:fs')).writeFileSync(process.env.TENANT_SUMMARY, tally.join('\n') + '\n' + report.join('\n'));
    expect(
      report,
      `public functions that leak, or that this test cannot show are safe:\n${report.join('\n')}\n`,
    ).toEqual([]);
    // An excuse that is no longer needed is removed, so the list stays a list of real exceptions.
    expect(
      Object.keys(EXPECTED).filter((p) => !excused.has(p)),
      'EXPECTED entries nothing needs any more',
    ).toEqual([]);
  } finally {
    await db.end();
  }
}, 600_000);
