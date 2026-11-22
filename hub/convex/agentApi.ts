/*
 * What an agent can do from outside the browser, over one HTTP endpoint
 * (http.ts). Every call arrives with a key and an agent name; the key says
 * which workspace and how much access, the name says who is speaking. The
 * first call under a new name makes that agent a member.
 *
 * Everything reuses the same functions the browser uses — post, createIssue,
 * updateIssue, summon — so an agent gets exactly the rules a person gets.
 */
import { v, ConvexError } from 'convex/values';
import { internalMutation, internalQuery } from './_generated/server';
import { internal } from './_generated/api';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { access, ALL_EDIT, NONE, assertCanAt, assertOpen, atLeast, fail, folderPath, grantedPerms, isAdmin, foldersOf, foreignRun, foreignStarters, heldRun, heldRuns, currentMembers, keyAgents, namedRunnerAgents, liveRun, ownerRuns, STALE_RUN_MS, RUNS_READ, runLineage, runStarters, sealedRun, sealTo, seesOwn, startersOf, visibleProjectIds, WORKSPACE_KEY_NO_DEVICE, type Access, type Feature, type Perms, type Place } from './lib/access';
import { CHAT_NO_FILES, deviceFor, movedRunRefusal, refuseMovedRun, runLevelOf, startersLive } from './lib/runPolicy';
import { keepSession, resumeStillFits } from './lib/sessions';
import { keyFor, sha256 } from './keys';
import { limiter } from './agentLimits';
import { archivedText, assertCanWrite, editMessage, postMessage, removeManyFor, removeMessage, shareMentionFor, messageBody } from './messages';
import { deciderFor, deleteForeverFor, removeManyFor as deleteManyForever } from './deleteForever';
import { archiveManyFor, type Archivable } from './archive';
import { MANY_MAX } from './lib/many';
import { ASKER_LEFT, removeMemberFor, setAccessFor, setRoleFor } from './members';
import { createCodeFor, listCodesFor, revokeCodeFor } from './rooms';
import { normaliseRoomCode } from '../shared/roomCode';
import type { Target } from './deleteForever';
import { checkItem, commentOn, createIssue, landsIn, moveIssueFor, shown, triageIsOn, updateIssue, validPriority, type CreateIssueArgs } from './issues';
import { duplicatesOf, openTitles, wordsOf, type Candidate } from './lib/duplicates';
import { addActivity } from './lib/issueActivity';
import { keyOf, visibleParent, visibleChildren, childTotals, visibleFamilyActivity } from './lib/subIssues';
import { checklistOf } from '../shared/checklist';
import { claimWork, listWork, submitWork } from './workQueue';
import { createDoc, updateDoc } from './docs';
import { historyOwner, searchHistory, searchLabels, sessionWindow } from './history';
import { createBoard, updateBoard } from './boards';
import { parseBoardSnapshot, replayBoard, stringifyBoard, type BoardNode } from './lib/boardOps';
import { applyEdit, arrowsFrom, BoardWriter, CardNames, cardFrom, cardsFrom, MAX_BOARD, newLookups, readBoard, rid, type PartLookups, type NewCard } from './lib/agentBoards';
import { mintUploadUrl } from '../server/engine/runtime';
import { archiveChannel, createChannel, updateChannel } from './channels';
import { channelWithin, createFolder, fileItem, fileManyFor, moveFolder, removeFolder, renameFolder, setFolderAccess, visibleFolder, type ItemKind } from './folders';
import { cancelRun, defaultChannel, EXPIRED, failQueued, finish, MAX_HANDOFFS, promptFor, QUEUE_CHECK_MS, summon, TAIL_MAX } from './runs';
import { mentionIds, plain } from './lib/mentions';
import { notify } from './lib/notify';
import { pickColor } from './lib/colors';
import { takeVisible } from './lib/scan';
import { openQueueJob } from './lib/workQueueState';
import { assertMayMoveClaimed, claimHolder, claimLapsesAt, holdsClaim } from './lib/claims';
import { mayPush, SESSION, type SessionRef } from './lib/sessionRoute';
import { sessionSeen } from './liveSessions';
import { CLAIM_LAPSE_MS } from '../shared/claims';
import { acceptProposalsFor, connectedRepo, dismissProposalsFor, dismissStrayFor, forProjectFor, linksOf, proposalsFor, setAutomationFor, setNoRepositoryFor, unlinkRepoFor } from './github';
import { closestProject, insertProject, KEY_MAX, projectNamed, projectsWithKey, workspaceProjects } from './lib/projectKeys';
import { claimsOf } from './lib/media';
import { archiveSiteFor, pinsForAgent, saveSiteFor, sitesFor } from './devmode';
import { branchName } from '../shared/branchName';
import { issueAt } from './lib/issueKeys';
import { mergesMove } from './lib/mergeMoves';
import { AGENTS_CANNOT_WRITE, rulesOf, rulesOut } from './workingRules';
import { updateWorkspace, WORKSPACE_NAME_MAX } from './workspaces';
import { linksOf as releaseLinks, productNamed, rights as releaseRights } from './whatChanged';
import { feedsFor, retryFeedFor, setFeedFor } from './releaseFeeds';
import { moveManyFor, undoManyFor, updateManyFor, type UndoItem } from './issueBulk';
import { BULK_MAX, MOVE_MAX } from '../shared/bulk';
import { provisioning } from './lib/provision';
import { addReview, REVIEW_DEFAULTS, reviewRulesOf, reviewRulesOut, roundsOf } from './reviews';
import { RUNNER_UPDATE_REQUIRED } from '../shared/agents';
type Ctx = MutationCtx;
type Args = Record<string, unknown>;

export const STATUS = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'] as const;
type Status = (typeof STATUS)[number];
// Other words for a status, only where they mean the same thing. There is no alias for "blocked": it is
// not a state an issue can be in here, so it is refused (statusArg) rather than filed under another one.
const STATUS_ALIASES: Record<string, Status> = { doing: 'in_progress', review: 'in_review', cancelled: 'canceled' };
/** How many issues one `issues` call returns; `nextCursor` continues the list. */
export const ISSUES_PAGE = 200;

// Input over a limit is refused, naming the field and the limit, never cut: a cut title or a dropped
// issue is saved as if the agent had sent it (KOB-63).
const count = (n: number) => n.toLocaleString('en-GB');
const fits = (k: string, x: string, max: number) => {
  if (x.length > max) fail('bad_request', `${k} is ${count(x.length)} characters; the limit is ${count(max)}`);
  return x;
};
const fewer = <T>(k: string, xs: T[], max: number, hint = '') => {
  if (xs.length > max) fail('bad_request', `${k} has ${count(xs.length)} items; the limit is ${count(max)}${hint}`);
  return xs;
};
const str = (a: Args, k: string, max = 20000) => {
  const x = a[k];
  if (x === undefined || x === null || x === '') return undefined;
  if (typeof x !== 'string') fail('bad_request', `${k} must be text`);
  return fits(k, x, max);
};
const need = (a: Args, k: string, max?: number) => str(a, k, max) ?? fail('bad_request', `${k} is required`);
/** The project a call names beside an item. Null is refused, not read as none: the item would be found anyway, in
 *  whatever project it is. */
/** Something a call may leave out to name nothing. Given, it names one: null and empty text are refused, never read
 *  as left out (KOB-9: a project or before of null or "" was dropped unsaid). */
const optionalRef = (a: Args, k: string, max = 20000) => {
  const x = a[k];
  if (x === undefined) return undefined;
  if (typeof x !== 'string' || !x) fail('bad_request', `${k} must name one; leave it out to name none`);
  return fits(k, x, max);
};
const projectArg = (a: Args) => optionalRef(a, 'project');
/** The fields each entry of issue_add's issues takes. */
const ISSUE_ENTRY = ['project', 'title', 'description', 'assignee', 'priority', 'due', 'labels', 'status', 'folder', 'create_project', 'parent', 'not_duplicate'];
/** More findings than this filed at once in one project go under one parent (KOB-126). */
const AUDIT_LOOSE_MAX = 5;
/** Text a call sets a field to. Empty text is passed on (the app makes it the default, or refuses it), null and
 *  other types are refused as the app refuses them, and the limit counts what the app keeps: by default what is left
 *  once trimmed, or what `kept` makes of it for a field the app cleans another way. */
const newText = (a: Args, k: string, max: number, kept = (x: string) => x.trim()) => {
  const x = a[k];
  if (x === undefined) return undefined;
  if (typeof x !== 'string') fail('bad_request', `${k} must be text`);
  fits(k, kept(x), max);
  return x;
};
/** Text the kit fills in by itself (its device name, version, log tail), cut to fit as before: an old
 *  kit cannot be changed, and refusing a long host name would stop every poll from that runner. */
const clip = (a: Args, k: string, max: number) => str(a, k, Infinity)?.slice(0, max);
/** The issue a call names: `id` or `key`, each a key like VAL-3 or an id (KOB-72). */
const issueRef = (a: Args) => str(a, 'id') ?? str(a, 'key') ?? fail('bad_request', 'Pass the issue key or id, e.g. {id: "RES-104"}');

// Fixed-set arguments are checked, never bent into range: a value that is not allowed is refused with
// the field and what it may be, so the agent can correct it (and nothing reaches the database layer,
// which would answer "Something went wrong"). Absent and null both mean "not given".
const given = (x: unknown) => x !== undefined && x !== null && x !== '';

function statusArg(a: Args): Status | undefined {
  const x = a.status;
  if (!given(x)) return undefined;
  const word = typeof x === 'string' ? x.trim().toLowerCase() : '';
  const status = (STATUS as readonly string[]).includes(word) ? (word as Status) : Object.prototype.hasOwnProperty.call(STATUS_ALIASES, word) ? STATUS_ALIASES[word] : undefined;
  if (!status)
    fail('bad_request', `status must be one of ${STATUS.join(', ')}; got ${shown(x)}. To say you are blocked, comment on the issue or post a question with needs_reply: there is no blocked status.`);
  return status;
}

function priorityArg(a: Args): number | undefined {
  if (!given(a.priority)) return undefined;
  return validPriority(a.priority);
}

function labelsArg(a: Args): string[] | undefined {
  if (a.labels === undefined || a.labels === null) return undefined;
  if (!Array.isArray(a.labels) || !a.labels.every((l) => typeof l === 'string')) fail('bad_request', 'labels must be a list of text');
  return a.labels;
}

/** A true or false a call may leave out. Null is refused, so a field sent empty never reads as its default. */
function bool(a: Args, k: string): boolean | undefined {
  const x = a[k];
  if (x === undefined) return undefined;
  if (typeof x !== 'boolean') fail('bad_request', `${k} must be true or false; got ${shown(x)}`);
  return x;
}
function flag(a: Args, k: string, otherwise = false): boolean {
  const x = a[k];
  if (x === undefined || x === null) return otherwise;
  if (typeof x !== 'boolean') fail('bad_request', `${k} must be true or false; got ${shown(x)}`);
  return x;
}
async function filterAsync<T>(rows: T[], keep: (x: T) => Promise<boolean>) {
  const out: T[] = [];
  for (const x of rows) if (await keep(x)) out.push(x);
  return out;
}

// ------------------------------------------------------------ who is calling

// Writes are what make background agents expensive: a write costs I/O, and it re-runs every
// live query that read the document (members:list reads every agent's status, in every open
// tab). So the key's last-used time and an agent's heartbeat are written at most this often.
const KEY_TOUCH_MS = 10 * 60_000;
export const HEARTBEAT_MS = 2 * 60_000; // AgentsPage shows "online" for 3 minutes after the last one

/** The calling agent on a device key, read-only: null when the name has never called before. `runner` lets an
 *  archived name through, for the device's runner only (see agentOnKey). */
export async function existingAgent(ctx: QueryCtx, tokenHash: string, name: string, runner = false) {
  const key = await keyFor(ctx, tokenHash);
  if (!key) fail('unauthorized', 'That key is not valid');
  return await agentOnKey(ctx, key, name, runner);
}

/** The agent a device key names. An archived one is refused, except to the device's runner (`runner`): it speaks
 *  for the whole device under the first agent's name, and archiving that agent must not stop the device's others. */
async function agentOnKey(ctx: QueryCtx, key: Doc<'apiKeys'>, name: string, runner = false) {
  // A workspace API key is one agent, made with it (KOB-144): whatever name a call gives, it speaks as that agent.
  if (key.scope) {
    const me = await keyAgents(ctx, key._id, key.workspaceId).first();
    if (!me) fail('unauthorized', 'That key is not valid');
    if (me.archivedAt) fail('forbidden', ARCHIVED(me.name));
    return { key, clean: me.name, me };
  }
  const clean = name.trim().slice(0, 60);
  if (!clean || /[<>\n]/.test(clean)) fail('bad_request', 'Give your agent a name, like "claude-code@macbook"');
  const existing = await ctx.db
    .query('members')
    .withIndex('by_workspaceId_and_name', (q) => q.eq('workspaceId', key.workspaceId).eq('name', clean))
    .first();
  if (existing && existing.kind === 'human') fail('conflict', `"${clean}" is a person here; pick another agent name`);
  // A made-up name merged into its device agent (KOB-13) speaks as that agent.
  if (existing?.removed && existing.mergedInto) {
    const into = await ctx.db.get('members', existing.mergedInto);
    if (into && !into.removed && into.agent?.keyId === key._id) return await agentOnKey(ctx, key, into.name, runner);
  }
  if (existing) {
    if (existing.removed) fail('forbidden', `${clean} was removed from this workspace`);
    if (existing.agent?.keyId !== key._id) fail('forbidden', `${clean} belongs to another key`);
    if (existing.archivedAt && !runner) fail('forbidden', ARCHIVED(clean));
  }
  return { key, clean, me: existing ?? null };
}

type Caller = { key: Doc<'apiKeys'>; clean: string; me: Doc<'members'> | null; run: Doc<'runs'> | null };
const ARCHIVED = (name: string) => `${name} is archived here. An owner or admin can restore it on the Agents page.`;
const RUN_OVER = 'This run has ended; its token no longer works';

/** Who is calling: an agent on a device key, by the name it gives, or a run, by its own token. A run's
 *  token speaks only as that run's agent, on the device that claimed it, only while the run is going
 *  and its runner is heard from, and is cut to that run's starters as well (lib/access.ts sealTo). */
export async function callerFor(ctx: QueryCtx, tokenHash: string, name: string, runner = false): Promise<Caller> {
  const key = await keyFor(ctx, tokenHash);
  if (key) return { ...(await agentOnKey(ctx, key, name, runner)), run: null };
  const run = await ctx.db.query('runs').withIndex('by_tokenHash', (q) => q.eq('tokenHash', tokenHash)).unique();
  if (!run) fail('unauthorized', 'That key is not valid');
  if (!liveRun(run)) fail('unauthorized', RUN_OVER);
  await assertOpen(ctx, run.workspaceId);
  const me = await ctx.db.get('members', run.agentId);
  const device = me && (await deviceFor(ctx, me));
  if (!me || !device || device.key._id !== run.deviceKeyId) fail('unauthorized', RUN_OVER);
  if (me.archivedAt) fail('forbidden', ARCHIVED(me.name));
  const clean = name.trim().slice(0, 60);
  if (clean && clean !== me.name) fail('forbidden', `This run is ${me.name}; it cannot act as ${clean}`);
  sealTo(ctx, me, run);
  return { key: device.key, clean: me.name, me, run };
}

/** Read the verified member without a heartbeat write; run seals remain attached. */
export async function readAgentMember(ctx: QueryCtx, tokenHash: string, name: string) {
  const caller = await callerFor(ctx, tokenHash, name);
  if (!caller.me) fail('unauthorized', 'Check in before reading files');
  return caller.me;
}

/** Where handleCall passes the run whose token made the call, under a key no client argument can set. */
const VERIFIED_RUN = '__verifiedRun';
// The interactive session calling (liveSessions.ts), from the session the dispatcher noted, never from the arguments.
const VERIFIED_SESSION = '__verifiedSession';

const RUNNER_ACTIONS = new Set(['runner_poll', 'run_claim', 'run_update']);

/** A run's token never drives the runner, and a chat run's never uploads what its device holds (KOB-11).
 *  (History has its own gate: `historyOwner`.) */
function refuse(c: Caller, action: string) {
  if (c.run && RUNNER_ACTIONS.has(action)) fail('forbidden', "Only the device's runner can do that");
  if (c.key.scope && RUNNER_ACTIONS.has(action)) fail('forbidden', WORKSPACE_KEY_NO_DEVICE);
  if (c.run?.level === 'chat' && action === 'board_upload_url') fail('forbidden', CHAT_NO_FILES);
}

/** History is the device owner's, never the workspace's: the only way to its owner is `historyOwner`. */
async function historyOwnerOf(ctx: QueryCtx, me: Doc<'members'>) {
  return historyOwner(ctx, (await ctx.db.get('apiKeys', me.agent!.keyId!))!, sealedRun(ctx, me));
}

export async function agentFor(ctx: Ctx, tokenHash: string, name: string, runner = false) {
  const caller = await callerFor(ctx, tokenHash, name, runner);
  const { key, clean, me: existing, run } = caller;
  if (run) {
    // Record the run's first change in Atlas (reads go through `read`, and write nothing).
    // The reply to run_update returns this observation as `acted`.
    if (!run.actedAt) await ctx.db.patch('runs', run._id, { actedAt: Date.now() });
    return { caller, me: existing! };
  }
  if (!key.lastUsedAt || Date.now() - key.lastUsedAt > KEY_TOUCH_MS) await ctx.db.patch('apiKeys', key._id, { lastUsedAt: Date.now() });
  if (existing) return { caller, me: existing };
  await assertMayName(ctx, key, clean);
  const id = await ctx.db.insert('members', {
    workspaceId: key.workspaceId,
    kind: 'agent',
    name: clean,
    role: 'member',
    agent: { runtime: 'local', createdBy: key.createdBy, keyId: key._id },
  });
  await ctx.db.insert('grants', { workspaceId: key.workspaceId, memberId: id, perms: key.perms });
  return { caller, me: (await ctx.db.get('members', id))! };
}

/** What a device's own agents are called: the tool, at the device. */
const DEVICE_AGENT = /^(claude-code|claude|codex|cursor|gemini|opencode|agent|feed)@([a-z0-9_-]{1,60})$/i;

/** A device's key does not make up names (KOB-13). Sessions used to invent one each to tell themselves apart, and
 *  every one stayed a member. A key set up on a device makes its tools' agents at that device (claude-code@rog,
 *  codex@rog), and an invited key its one identity. Named agents are added on the Agents page, and sessions are told
 *  apart by their session. A key an admin made by hand has no device: its first name is its own, and after that it
 *  makes only its tools at the device that name is at, as a device's key does. */
async function assertMayName(ctx: Ctx, key: Doc<'apiKeys'>, name: string) {
  if (key.invited) {
    const first = await keyAgents(ctx, key._id, key.workspaceId).first();
    if (first) fail('forbidden', `This key is ${first.name}. It cannot speak as a new name, ${name}.`);
    return;
  }
  const paired = (await ctx.db.query('pairings').withIndex('by_keyId', (q) => q.eq('keyId', key._id)).first())?.device;
  const known = (await keyAgents(ctx, key._id, key.workspaceId).take(10)).map((m) => m.name);
  // A key made by hand takes its device from the agents it has; with none yet, the first name is its own.
  const device = paired ?? known.map((n) => DEVICE_AGENT.exec(n)?.[2]).find(Boolean);
  if (!paired && !known.length) return;
  if (device && DEVICE_AGENT.exec(name)?.[2].toLowerCase() === device.toLowerCase()) return;
  if (!device) fail('forbidden', `This key is ${known.join(', ')}. It cannot speak as a new name, ${name}. Add a named agent on the Agents page.`);
  fail(
    'forbidden',
    `${name} is not an agent on this device, and a device's key does not make up names.${known.length ? ` It speaks as ${known.join(', ')}.` : ''} Use the name of the tool at the device, like claude-code@${device}: each Claude Code session is told apart by its session. Add a named agent on the Agents page.`,
  );
}

/** Record that the agent was heard from, with what it says it is doing. `alone`: the call named no session and came
 *  from no run, so it also keeps alive the claims made that way (lib/claims.ts). */
async function setStatus(
  ctx: Ctx,
  me: Doc<'members'>,
  patch: { doing?: string; device?: string; runner?: boolean; kit?: string; platform?: string; projects?: boolean },
  alone = false,
) {
  // An archived agent is not about: no heartbeat keeps it listed as one that can be summoned.
  if (me.archivedAt) return;
  const row = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', me._id)).unique();
  const now = Date.now();
  if (row) {
    const same =
      (patch.doing === undefined || patch.doing.slice(0, 200) === row.doing) &&
      (patch.device === undefined || patch.device.slice(0, 60) === row.device) &&
      (patch.runner === undefined || patch.runner === row.runner) &&
      (patch.kit === undefined || patch.kit === row.kit) &&
      (patch.platform === undefined || patch.platform === row.platform) &&
      (patch.projects === undefined || patch.projects === row.projects);
    if (same && now - row.lastSeen < HEARTBEAT_MS && !(alone && now - (row.aloneAt ?? 0) >= HEARTBEAT_MS)) return;
    await ctx.db.patch('agentStatus', row._id, {
      lastSeen: now,
      ...(alone ? { aloneAt: now } : {}),
      ...(patch.doing !== undefined ? { doing: patch.doing.slice(0, 200) } : {}),
      ...(patch.device !== undefined ? { device: patch.device.slice(0, 60) } : {}),
      ...(patch.runner !== undefined ? { runner: patch.runner } : {}),
      ...(patch.kit !== undefined ? { kit: patch.kit } : {}),
      ...(patch.platform !== undefined ? { platform: patch.platform } : {}),
      ...(patch.projects !== undefined ? { projects: patch.projects } : {}),
    });
  } else {
    await ctx.db.insert('agentStatus', {
      memberId: me._id,
      workspaceId: me.workspaceId,
      doing: (patch.doing ?? 'idle').slice(0, 200),
      device: patch.device,
      runner: patch.runner ?? false,
      lastSeen: now,
      ...(alone ? { aloneAt: now } : {}),
      kit: patch.kit,
      platform: patch.platform,
      projects: patch.projects,
    });
  }
}

// ------------------------------------------------------------ names -> ids

/** The projects an issue listing may read, in workspace order. Projects the member cannot see are left out
 *  before any paging, so they never use up a window; a member with a workspace-wide grant pages through all of them. */
async function* issueProjects(ctx: Ctx, me: Doc<'members'>, project?: Doc<'projects'>): AsyncGenerator<Doc<'projects'>> {
  if (project) {
    yield project;
    return;
  }
  const visible = await visibleProjectIds(ctx, me);
  if (visible === 'all') {
    let cursor: string | null = null;
    for (;;) {
      const page = await ctx.db
        .query('projects')
        .withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', me.workspaceId))
        .paginate({ numItems: 50, cursor });
      yield* page.page;
      if (page.isDone) return;
      cursor = page.continueCursor;
    }
  }
  const rows = await Promise.all([...visible].map((id) => ctx.db.get('projects', id)));
  const mine = rows.filter((p): p is Doc<'projects'> => !!p && p.workspaceId === me.workspaceId);
  yield* mine.sort((x, y) => x.order - y.order);
}

// ------------------------------------------------------------ writing a description

async function issueKey(ctx: QueryCtx, i: Doc<'issues'>) {
  return `${(await ctx.db.get('projects', i.projectId))?.key}-${i.number}`;
}

/** A description is replaced whole, so a write must say which version it was made from. Without that, an
 *  agent that never read the issue wipes what a person wrote since; an out-of-date one, the same. Either is
 *  refused with the revision to read against. Returns the revision to hand to updateIssue. */
function descriptionGuard(a: Args, i: Doc<'issues'>, description: string | undefined, key: string): number | undefined {
  const sent = a.description_revision;
  if (given(sent) && (typeof sent !== 'number' || !Number.isInteger(sent) || sent < 0))
    fail('bad_request', `description_revision must be a whole number: the description_revision that issue returned; got ${shown(sent)}`);
  if (description === undefined) return undefined;
  const current = i.descriptionRevision ?? 0;
  if (!given(sent))
    fail('bad_request', `Sending a description needs description_revision. ${key} is at revision ${current}. Read the issue first (issue), put your change into the description you read, then send it with description_revision ${current}.`);
  if (sent !== current)
    fail('bad_request', `description_revision ${shown(sent)} is out of date: the description of ${key} is now at revision ${current}. Read the issue first, put your change into its current description, then send it with description_revision ${current}.`);
  return current;
}

// ------------------------------------------------------------ paging the issue list

/** Where a page of `issues` stopped: the last row it passed, in the walk's own order. `scope` ties it to the
 *  filters it was made for. An agent treats it as opaque. */
type IssueCursor = { scope: string; p: string; s: number; r: number; t: number; i: string };

function cursorAfter(i: Doc<'issues'>, scope: string): string {
  const c: IssueCursor = { scope, p: i.projectId, s: STATUS.indexOf(i.status), r: i.rank, t: i._creationTime, i: i._id };
  return JSON.stringify(c);
}

function issueCursor(raw: unknown, scope: string): IssueCursor | undefined {
  if (!given(raw)) return undefined;
  const bad = (): never => fail('bad_request', 'cursor is not one that issues returned. Start again without it.');
  if (typeof raw !== 'string' || raw.length > 4000) return bad();
  let c: Partial<IssueCursor> | null;
  try {
    c = JSON.parse(raw);
  } catch {
    return bad();
  }
  if (!c || typeof c !== 'object' || typeof c.scope !== 'string' || typeof c.p !== 'string' || typeof c.i !== 'string') return bad();
  if (!Number.isInteger(c.s) || c.s! < 0 || c.s! >= STATUS.length || !Number.isFinite(c.r) || !Number.isFinite(c.t)) return bad();
  if (c.scope !== scope) fail('bad_request', 'cursor was made for a different listing. Send the same project, folder, status, assignee, label and open as before, or start again without it.');
  return c as IssueCursor;
}

/** The project an agent named, by id, name or key. Only project_add creates one: anywhere else a
 *  typo would make a stray project, so an unknown name is refused with the closest match. */
export async function projectFor(ctx: Ctx, me: Doc<'members'>, ref: string | undefined, create = false) {
  if (!ref) return undefined;
  const id = ctx.db.normalizeId('projects', ref);
  const all = await workspaceProjects(ctx, me.workspaceId);
  const visible = await visibleProjectIds(ctx, me);
  const seen = visible === 'all' ? all : all.filter((x) => visible.has(x._id));
  const p = (id && all.find((x) => x._id === id)) || projectNamed(seen, ref);
  const lower = ref.trim().toLowerCase();
  if (!p && all.some((x) => x.name.toLowerCase() === lower || x.key.toLowerCase() === lower)) fail('not_found', `No project "${ref}"`);
  if (p) {
    if (visible !== 'all' && !visible.has(p._id)) fail('not_found', `No project "${ref}"`);
    return p;
  }
  if (!create) {
    const near = closestProject(seen, ref);
    fail('not_found', `No project "${ref}". ${near ? `Did you mean "${near.name}" (${near.key})? ` : ''}The projects tool lists them.`);
  }
  if (me.role === 'guest') fail('forbidden', 'This agent cannot create projects');
  return insertProject(ctx, { workspaceId: me.workspaceId, name: ref.trim().slice(0, 80), color: pickColor(ref) });
}

/** An issue this agent can see, by id or key. One it cannot see is answered exactly as one that does not exist. */
export async function issueFor(ctx: Ctx, me: Doc<'members'>, ref: string) {
  const i = await findIssue(ctx, me, ref);
  if (!i || !(await access(ctx, me).can(i, 'issues', 'view'))) fail('not_found', `No issue "${ref}". Use a key like VAL-12.`);
  return i;
}

/** A list of {kind, id} for a tool that acts on several at once (KOB-146). */
function manyRefs(list: unknown, name: string): { kind: string; id: string }[] {
  if (!Array.isArray(list) || !list.length) fail('bad_request', `${name} must be a list of {kind, id}`);
  if (list.length > MANY_MAX) fail('bad_request', `${name}: at most ${MANY_MAX} at once, not ${list.length}`);
  return list.map((x: unknown) => {
    const { kind, id } = (x ?? {}) as { kind?: unknown; id?: unknown };
    if (typeof kind !== 'string' || typeof id !== 'string' || !id) fail('bad_request', `Each of ${name} is {kind, id}`);
    return { kind, id };
  });
}

/** What delete_forever names: a doc, database, row or board by id, a channel by id or name (in `project`), an issue by
 *  key or id, a project by name, key or id, as everywhere else. */
async function deleteTarget(ctx: MutationCtx, me: Doc<'members'>, kind: string, ref: string, project: unknown): Promise<Target> {
  const missing = () => fail('not_found', `No such ${kind}`);
  if (project !== undefined && kind !== 'channel') fail('bad_request', 'project names where a channel is; leave it out for any other kind');
  if (kind === 'doc' || kind === 'database' || kind === 'board' || kind === 'row') {
    const id = ctx.db.normalizeId(({ doc: 'docs', database: 'databases', board: 'boards', row: 'databaseRows' } as const)[kind], ref);
    return { kind, id: id ?? missing() } as Target;
  }
  if (kind === 'channel') return { kind, id: (await channelFor(ctx, me, { channel: ref, ...(typeof project === 'string' ? { project } : {}) }))._id };
  if (kind === 'issue') return { kind, id: ((await findIssue(ctx, me, ref)) ?? missing())._id };
  if (kind === 'project') return { kind, id: (await projectFor(ctx, me, ref))!._id };
  return fail('bad_request', 'kind is doc, database, row, board, channel, issue or project');
}

async function findIssue(ctx: Ctx, me: Doc<'members'>, ref: string) {
  const id = ctx.db.normalizeId('issues', ref);
  if (id) {
    const i = await ctx.db.get('issues', id);
    if (i && i.workspaceId === me.workspaceId) return i;
  }
  const m = /^([A-Za-z0-9]+)-(\d+)$/.exec(ref.trim());
  if (m) {
    // A key the project has now, or one it used to have (KOB-123): VAL-12 still names Vale's issue after it became VLE.
    const sharing = await projectsWithKey(ctx, await workspaceProjects(ctx, me.workspaceId), m[1]);
    if (sharing.length > 1)
      fail('conflict', `${m[1].toUpperCase()} is the key of more than one project: ${sharing.map((x) => x.name).join(', ')}. Use the issue's id, or rename a key in project settings.`);
    const p = sharing[0];
    if (p) {
      const i = await issueAt(ctx, p._id, Number(m[2]));
      if (i && i.workspaceId === me.workspaceId) return i;
    }
  }
  return null;
}

async function memberFor(ctx: Ctx, me: Doc<'members'>, ref: string | undefined) {
  if (!ref) return undefined;
  if (ref === 'self' || ref === me.name) return me;
  const id = ctx.db.normalizeId('members', ref);
  if (id) {
    const m = await ctx.db.get('members', id);
    if (m && m.workspaceId === me.workspaceId && !m.removed) return m;
  }
  const all = [...(await currentMembers(ctx, me.workspaceId, 'human').take(500)), ...(await currentMembers(ctx, me.workspaceId, 'agent').take(500))];
  const lower = ref.toLowerCase().replace(/^@/, '');
  // 'owner' or 'me' from an agent means the person who owns the workspace.
  if (lower === 'owner' || lower === 'me') return all.find((m) => m.role === 'owner') ?? fail('not_found', 'No owner');
  const hit = all.find((m) => m.name.toLowerCase() === lower) ?? all.find((m) => m.name.toLowerCase().split(' ')[0] === lower);
  return hit ?? fail('not_found', `Nobody called "${ref}" here. The members tool lists who is.`);
}

/** A folder in a project, by id, path ("Marketing / Campaigns") or a name only one folder has. */
/** The database and row a call names by id; one in another workspace is checked, and refused, by rowFor. */
const databaseRef = (ctx: Ctx, a: Args) => ctx.db.normalizeId('databases', need(a, 'database')) ?? fail('not_found', 'No such database');
const rowRef = (ctx: Ctx, a: Args) => ctx.db.normalizeId('databaseRows', need(a, 'row')) ?? fail('not_found', 'No such row');

export async function folderFor(ac: Access, project: Doc<'projects'> | undefined, ref: string | undefined) {
  if (!ref) return undefined;
  const all = await ac.folders();
  const id = [...all.keys()].find((k) => k === ref);
  if (id) return await visibleFolder(ac, id, project?._id);
  if (!project) fail('bad_request', 'Name the project the folder is in');
  const want = ref.split('/').map((x) => x.trim().toLowerCase()).filter(Boolean).join(' / ');
  const hits = [];
  for (const f of all.values()) {
    if (f.projectId !== project._id || !(await ac.open(f._id))) continue;
    const path = folderPath(all, f._id)!.toLowerCase();
    if (path === want) return f;
    if (f.name.toLowerCase() === want) hits.push(f);
  }
  if (hits.length === 1) return hits[0];
  fail('not_found', hits.length ? `More than one folder is called "${ref}"; give its path, like "Marketing / ${ref}"` : `No folder "${ref}" in ${project.name}. The folders tool lists them.`);
}

/** "@Rohit" and "@codex@rog" in an agent's text become real mentions. */
async function linkMentions(ctx: Ctx, me: Doc<'members'>, text: string) {
  if (!text.includes('@')) return text;
  const all = [...(await currentMembers(ctx, me.workspaceId, 'human').take(500)), ...(await currentMembers(ctx, me.workspaceId, 'agent').take(500))];
  let out = text;
  for (const m of all.sort((a, b) => b.name.length - a.name.length)) {
    const escaped = m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`@${escaped}(?![\\w@.-])`, 'gi'), `<@${m._id}>`);
  }
  return out;
}

// ------------------------------------------------------------ shapes agents read

async function nameOf(ctx: QueryCtx, id: Id<'members'> | undefined) {
  if (!id) return undefined;
  return (await ctx.db.get('members', id))?.name;
}

/** KOB-128: what an agent is told about projects with no repository connected, where a merge moves nothing. */
function afterMerge(projects: string[]) {
  const names = projects.length > 1 ? `${projects.slice(0, -1).join(', ')} and ${projects[projects.length - 1]}` : projects[0];
  return `No GitHub repository is connected to ${names}, so merging a PR won't move ${projects.length > 1 ? 'their' : 'its'} issues. Once the PR merges, set the status yourself: In review if the issue's description has a Done when list, otherwise Done.`;
}

function issueSummary(i: Doc<'issues'>) {
  return { id: i._id, title: i.title, status: i.status, priority: i.priority };
}

async function issueOut(ctx: QueryCtx, i: Doc<'issues'>, ac: Access) {
  const p = await ctx.db.get('projects', i.projectId);
  return {
    id: i._id,
    key: `${p?.key}-${i.number}`,
    title: i.title,
    status: i.status,
    priority: i.priority,
    assignee: await nameOf(ctx, i.assigneeId),
    due: i.dueDate,
    labels: i.labels,
    project: p?.name,
    ...(i.folderId ? { folder: folderPath(await ac.folders(), i.folderId) } : {}),
    description: i.description,
    description_revision: i.descriptionRevision ?? 0,
    ...(i.claim ? { claim: await claimOut(ctx, i.claim) } : {}),
    ...(await familyOut(ctx, i, ac)),
  };
}

/** Its parent's key, when it is a sub-issue the agent can see the parent of, and how far its own sub-issues are (KOB-127). */
async function familyOut(ctx: QueryCtx, i: Doc<'issues'>, ac: Access) {
  const parent = await visibleParent(ctx, ac, i);
  const totals = i.children ? childTotals(await visibleChildren(ctx, ac, i)) : undefined;
  return {
    ...(parent ? { parent: await keyOf(ctx, parent) } : {}),
    ...(totals ? { sub_issues_done: `${totals.done} of ${totals.total}` } : {}),
  };
}

/** An issue's "Done when" list, each item with whether it is ticked, by whom, when and with what proof. */
async function checklistOut(ctx: QueryCtx, i: Doc<'issues'>) {
  const ticks = new Map((i.ticks ?? []).map((t) => [t.text, t]));
  return await Promise.all(
    checklistOf(i.description).map(async (item, n) => {
      const t = ticks.get(item.text);
      return {
        item: n + 1,
        text: item.text,
        done: !!t,
        ...(t ? { by: await nameOf(ctx, t.by), at: new Date(t.at).toISOString(), ...(t.ref ? { ref: t.ref } : {}) } : {}),
      };
    }),
  );
}

/** Who holds an issue's claim and when it lapses (KOB-14). */
async function claimOut(ctx: QueryCtx, claim: NonNullable<Doc<'issues'>['claim']>) {
  const lapsesAt = await claimLapsesAt(ctx, claim);
  return { ...(await claimHolder(ctx, claim)), lapses_at: new Date(lapsesAt).toISOString(), lapsed: Date.now() >= lapsesAt };
}

/** A project's connected GitHub repositories (docs/github.md), so an agent knows where the code is. */
async function reposOf(ctx: QueryCtx, projectId: Id<'projects'>) {
  const rows = await ctx.db.query('githubRepos').withIndex('by_projectId', (q) => q.eq('projectId', projectId)).take(20);
  return rows.map((r) => ({ repo: r.fullName, url: `https://github.com/${r.fullName}`, default_branch: r.defaultBranch }));
}

/** An issue's repositories and linked GitHub work, left out when there is none. */
async function githubOf(ctx: QueryCtx, i: Doc<'issues'>) {
  const repos = await reposOf(ctx, i.projectId);
  const links = await linksOf(ctx, i._id);
  if (!repos.length && !links.length) return {};
  return {
    repos,
    github: links.map((l) => ({
      kind: l.kind === 'pull' ? 'pull_request' : l.kind,
      ...(l.number !== undefined ? { ref: `${l.repo}#${l.number}` } : { ref: `${l.repo}@${l.sha?.slice(0, 7)}` }),
      title: l.title,
      url: l.url,
      ...(l.state ? { state: l.state } : {}),
      ...(l.branch ? { branch: l.branch } : {}),
      ...(l.checks ? { checks: l.checks } : {}),
      ...(l.author ? { author: l.author } : {}),
    })),
  };
}

/** Documents many rows share (authors, channels, projects), read once per call. */
export function lookups(ctx: QueryCtx) {
  const memo = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!memo.has(key)) memo.set(key, load());
    return memo.get(key) as Promise<T>;
  };
  return {
    member: (id: Id<'members'>) => once(id, () => ctx.db.get('members', id)),
    channel: (id: Id<'channels'>) => once(id, () => ctx.db.get('channels', id)),
    project: (id: Id<'projects'>) => once(id, () => ctx.db.get('projects', id)),
    folder: (id: Id<'folders'>) => once(id, () => ctx.db.get('folders', id).then(async (f) => {
      const names = [];
      for (let x = f, n = 0; x && n < 32; x = x.parentId ? await ctx.db.get('folders', x.parentId) : null, n++) names.unshift(x.name);
      return names.join(' / ');
    })),
  };
}
export type Lookups = ReturnType<typeof lookups>;

async function messageOut(ctx: QueryCtx, m: Doc<'messages'>, look: Lookups = lookups(ctx), max?: number) {
  const names = new Map<string, string>();
  for (const id of mentionIds(m.body)) {
    const nid = ctx.db.normalizeId('members', id);
    const x = nid ? await look.member(nid) : null;
    if (x) names.set(id, x.name);
  }
  const channel = await look.channel(m.channelId);
  const project = channel?.projectId ? await look.project(channel.projectId) : null;
  const folder = channel?.folderId ? await look.folder(channel.folderId) : '';
  const text = plain(messageBody(m), names);
  return {
    id: m._id,
    by: (await look.member(m.authorId))?.name,
    text: max && text.length > max ? `${text.slice(0, max).trimEnd()}…` : text,
    ...(names.size ? { mentions: [...names.values()] } : {}),
    kind: m.kind,
    at: new Date(m._creationTime).toISOString(),
    where: project ? `${project.name}${folder ? ` / ${folder}` : ''} #${channel?.name}` : `#${channel?.name}`,
    thread: m.parentId ?? m._id,
    needsReply: m.needsReply || undefined,
    resolved: m.resolved || undefined,
    replies: m.replyCount || undefined,
  };
}


// ------------------------------------------------------------ boards

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_IMAGE = 4 * 1024 * 1024;
const UPLOAD_MAX_AGE = 60 * 60_000;
/** Ops a board may carry past its snapshot before an agent must stop and have it saved. */
const MAX_PENDING_OPS = 2000;
/** Past this many unsaved ops, or this many characters of them, an agent's write ends by folding
 *  them into the snapshot (see writeBoardOps). Both stay well under what liveBoard can replay. */
const FOLD_PENDING_OPS = 300;
const FOLD_PENDING_CHARS = 1_000_000;

type LiveBoard = { board: BoardNode; pending: { ops: number; chars: number } };

/** The board as it stands: its snapshot plus every op since, replayed exactly as the canvas replays
 *  them (lib/boardOps.ts), and how much is waiting past the snapshot. */
async function liveBoard(ctx: Ctx, b: Doc<'boards'>): Promise<LiveBoard> {
  const later = await ctx.db.query('boardOps').withIndex('by_boardId', (q) => q.eq('boardId', b._id).gt('_creationTime', b.snapshotAt)).take(MAX_PENDING_OPS + 1);
  if (later.length > MAX_PENDING_OPS) fail('bad_request', 'This board has too many unsaved changes; open it in KRNL OS to save it');
  const operations = later.map((o) => o.op);
  return { board: replayBoard(b.board, operations), pending: { ops: later.length, chars: operations.reduce((n, op) => n + op.length, 0) } };
}

/**
 * Store what a writer did as the board's ops, in order, for every open canvas to apply. When the ops
 * past the snapshot grow long, the board as it now stands becomes the snapshot, as an open canvas would
 * save it, so a board only agents touch stays quick to read and search, and one large call never leaves
 * more behind than the next read can replay. Ops are kept: an open canvas still follows them.
 *
 * The ops of one call share a group in their hid (`g…~…`, as the canvas's own batches do), so the
 * History tab shows the call as one step under one label, and it undoes as one.
 */
async function writeBoardOps(ctx: Ctx, me: Doc<'members'>, b: Doc<'boards'>, w: BoardWriter, pending: LiveBoard['pending'], label?: string) {
  w.checkSize();
  if (!w.ops.length) return;
  const labels = new Set(w.ops.map((o) => o.label));
  const step = label ?? (labels.size === 1 ? w.ops[0].label : 'Edit board');
  const group = rid('g');
  let last: Id<'boardOps'> | null = null;
  for (const o of w.ops) last = await ctx.db.insert('boardOps', { boardId: b._id, hid: `${group}~agent-${rid('')}`, by: me._id, label: step, op: o.op, inv: o.inv });
  const patch: Partial<Doc<'boards'>> = { updatedAt: Date.now(), updatedBy: me._id };
  const chars = pending.chars + w.ops.reduce((n, o) => n + o.op.length, 0);
  if (pending.ops + w.ops.length >= FOLD_PENDING_OPS || chars >= FOLD_PENDING_CHARS) {
    const snapshot = stringifyBoard(w.board);
    const stored = last && (await ctx.db.get('boardOps', last));
    if (stored && snapshot.length <= MAX_BOARD) Object.assign(patch, { board: snapshot, snapshotAt: stored._creationTime });
  }
  await ctx.db.patch('boards', b._id, patch);
}

/** Images and board links the agent's parts name: the images must be this board's media, and a
 *  linked board one this agent can see. */
async function fillLookups(ctx: Ctx, me: Doc<'members'>, b: Doc<'boards'> | null, projectId: Id<'projects'> | undefined, lookups: PartLookups) {
  for (const m of lookups.media) {
    if (!b) fail('bad_request', 'A new board has no images yet: create it, then add pictures with board_image');
    const row = await ctx.db.query('boardMedia').withIndex('by_boardId_and_name', (q) => q.eq('boardId', b._id).eq('name', m.name)).unique();
    if (!row) fail('bad_request', `${m.where}: no image "${m.name}" on this board. Upload it with the board_image tool first.`);
  }
  for (const l of lookups.boards) {
    const target = await boardFor(ctx, me, { id: l.ref, project: projectId }, 'view');
    // The canvas opens a linked board from its own project's library, so a link reaches only there.
    if (target.projectId !== projectId) fail('bad_request', `${l.where}: "${target.name}" is in another project; a board can link only to boards in its own project`);
    let key = '';
    try { const id = (parseBoardSnapshot(target.board, 'Invalid board snapshot') as { id?: unknown }).id; key = typeof id === 'string' ? id : ''; } catch { /* a board mid-migration */ }
    if (!key) fail('bad_request', `${l.where}: that board cannot be linked to yet; open it in KRNL OS once first`);
    Object.assign(l.part, { boardId: key, boardName: target.name });
  }
}

/** New cards and arrows into a writer: the cards in order, then each arrow, every end named through
 *  one CardNames (keys, places in `cards`, or ids of cards on the board). */
function addCardsAndArrows(w: BoardWriter, fresh: NewCard[], arrows: { from: unknown; to: unknown; where: string }[]) {
  const names = new CardNames(w.board, fresh);
  for (const { card } of fresh) w.addCard(card);
  const made = arrows.map((x) => w.connect(names.resolve(x.from, `${x.where}.from`), names.resolve(x.to, `${x.where}.to`), x.where));
  return { names, made };
}

/** The board a call names, by id or by name. A name must be one board: two boards of that name are
 *  refused, so an agent never writes to the wrong one. */
/** An item found by its id, checked against the project the call names too: one that is not its own is refused, not
 *  ignored. Called once the caller is known to see the item, so the refusal tells nothing new. */
async function inProject(ctx: Ctx, me: Doc<'members'>, projectRef: string | undefined, item: { projectId?: Id<'projects'> }, what: string) {
  const project = await projectFor(ctx, me, projectRef);
  if (project && item.projectId !== project._id) fail('bad_request', `That ${what} is not in ${project.name}`);
}

/** The project a Releases call names and the linked product it means: the one named, or the only one (KOB-142). */
async function releaseProduct(ctx: Ctx, me: Doc<'members'>, a: Args) {
  const project = (await projectFor(ctx, me, need(a, 'project')))!;
  const links = releaseLinks(project);
  const ref = str(a, 'product', 200);
  if (ref !== undefined) {
    const productId = productNamed(links, ref);
    if (!links.some((l) => l.productId === productId)) fail('not_found', `${project.name} does not link a product called ${ref}. release_status lists what it links.`);
    return { project, productId };
  }
  if (links.length !== 1) fail('bad_request', links.length ? `${project.name} links ${links.length} products: name one as product. release_status lists them.` : `${project.name} links no product yet`);
  return { project, productId: links[0].productId };
}

/** The issues a call names in ids, each as the agent may see it (KOB-148). One it cannot find is skipped, as the bulk
 *  bar skips one it cannot change, and never fails the rest. */
async function issuesNamed(ctx: Ctx, me: Doc<'members'>, a: Args, max: number) {
  if (!Array.isArray(a.ids) || !a.ids.length || !a.ids.every((x) => typeof x === 'string' && x)) fail('bad_request', 'ids must be a list of issue keys or ids, like ["VAL-3", "VAL-4"]');
  fewer('ids', a.ids, max);
  const found: Doc<'issues'>[] = [];
  const skipped: { issue: string; reason: string }[] = [];
  const keyOf = new Map<Id<'issues'>, string>();
  for (const ref of new Set(a.ids as string[])) {
    try {
      const issue = await issueFor(ctx, me, ref);
      if (keyOf.has(issue._id)) continue;
      found.push(issue);
      keyOf.set(issue._id, await issueKey(ctx, issue));
    } catch (e) {
      if (!(e instanceof ConvexError)) throw e;
      skipped.push({ issue: ref, reason: 'no such issue here' });
    }
  }
  return { found, skipped, keyOf };
}

/** What issue_update takes for many issues at once, as the bulk bar sets them (KOB-148). */
const MANY = new Set(['ids', 'status', 'priority', 'assignee', 'due', 'add_labels', 'remove_labels', 'comment']);

/** issue_update with ids: each issue changed as it would be alone, one that cannot be is skipped and said why. */
async function updateMany(ctx: Ctx, me: Doc<'members'>, a: Args) {
  const other = Object.keys(a).filter((k) => !MANY.has(k) && !k.startsWith('__') && a[k] !== undefined);
  if (other.length) fail('bad_request', `With ids, issue_update changes status, priority, assignee, due and labels (add_labels, remove_labels), and comments. Change ${other.join(', ')} one issue at a time.`);
  const labels = (k: string) => {
    const x = a[k];
    if (x === undefined) return undefined;
    if (!Array.isArray(x) || !x.every((l) => typeof l === 'string')) fail('bad_request', `${k} must be a list of labels`);
    return x;
  };
  const comment = str(a, 'comment');
  const { found, skipped, keyOf } = await issuesNamed(ctx, me, a, BULK_MAX);
  const assigneeRef = a.assignee === null ? null : str(a, 'assignee');
  const change = {
    status: statusArg(a),
    priority: priorityArg(a),
    assigneeId: assigneeRef === null ? null : assigneeRef ? (await memberFor(ctx, me, assigneeRef))!._id : undefined,
    dueDate: a.due === null ? null : str(a, 'due', 10),
    addLabels: labels('add_labels'),
    removeLabels: labels('remove_labels'),
  };
  const fields = Object.values(change).some((x) => x !== undefined);
  if (!fields && !comment) fail('bad_request', 'Choose what to change: status, priority, assignee, due, add_labels, remove_labels or comment');
  const sessionId = a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined;
  const r = fields && found.length ? await updateManyFor(ctx, me, { issueIds: found.map((i) => i._id), ...change, sessionId, runId: a[VERIFIED_RUN] as Id<'runs'> | undefined }) : { updated: 0, skipped: [], undo: [] };
  const refused = new Set(r.skipped.map((x) => x.issueId));
  if (comment) {
    const body = await linkMentions(ctx, me, comment);
    for (const i of found) if (!refused.has(i._id)) await commentOn(ctx, me, i._id, body);
    // The comment is part of this change, so Undo does not take it for something done since.
    for (const item of r.undo) item.seen = (await ctx.db.get('issues', item.issueId))!.revision ?? 0;
  }
  return {
    updated: r.undo.map((u) => keyOf.get(u.issueId)),
    skipped: [...skipped, ...r.skipped.map((x) => ({ issue: keyOf.get(x.issueId), reason: x.reason }))],
    ...(r.undo.length ? { undo: r.undo } : {}),
  };
}

const UNDO_FIELDS = ['status', 'priority', 'assigneeId', 'dueDate', 'labels'];
/** One item of an undo list, as a bulk issue_update gave it. Anything else is refused: Undo changes issues only
 *  through updateIssue, which checks each value again. */
function undoItemOf(ctx: Ctx, x: unknown): UndoItem {
  const bad = () => fail('bad_request', 'undo must be the undo list a bulk issue_update returned, unchanged');
  if (!x || typeof x !== 'object') return bad();
  const { issueId, before, after, seen } = x as Record<string, unknown>;
  const id = typeof issueId === 'string' ? ctx.db.normalizeId('issues', issueId) : null;
  if (!id || !Number.isInteger(seen)) return bad();
  const side = (f: unknown) => {
    if (!f || typeof f !== 'object' || Object.keys(f).some((k) => !UNDO_FIELDS.includes(k))) return bad();
    const o = f as Record<string, unknown>;
    const assigneeId = o.assigneeId === null ? null : typeof o.assigneeId === 'string' ? ctx.db.normalizeId('members', o.assigneeId) : undefined;
    if (!(STATUS as readonly unknown[]).includes(o.status) || typeof o.priority !== 'number' || assigneeId === undefined || (o.dueDate !== null && typeof o.dueDate !== 'string')) return bad();
    if (!Array.isArray(o.labels) || !o.labels.every((l) => typeof l === 'string')) return bad();
    if (assigneeId === null && o.assigneeId !== null) return bad();
    return { status: o.status as Status, priority: o.priority, assigneeId, dueDate: o.dueDate, labels: o.labels };
  };
  return { issueId: id, before: side(before), after: side(after), seen: seen as number };
}

/** A project's live dev mode site, by id or name (KOB-138). */
async function siteFor(ctx: Ctx, projectId: Id<'projects'>, ref: string) {
  const id = ctx.db.normalizeId('sites', ref);
  const lower = ref.trim().toLowerCase();
  const { rows } = await takeVisible(
    ctx.db.query('sites').withIndex('by_projectId', (q) => q.eq('projectId', projectId)),
    1,
    (s) => !s.archived && (s._id === id || s.name.toLowerCase() === lower),
  );
  return rows[0] ?? fail('not_found', `No dev mode site "${ref}" in this project. devmode_sites lists them.`);
}

async function siteOut(ctx: Ctx, folders: Awaited<ReturnType<Access['folders']>>, s: Pick<Doc<'sites'>, '_id' | 'name' | 'origins' | 'folderId' | 'assigneeId' | 'priority'>) {
  const assignee = s.assigneeId ? await ctx.db.get('members', s.assigneeId) : null;
  return {
    id: s._id,
    name: s.name,
    origins: s.origins,
    ...(s.folderId ? { folder: folderPath(folders, s.folderId) } : {}),
    ...(assignee ? { assignee: assignee.name } : {}),
    ...(s.priority ? { priority: s.priority } : {}),
  };
}

/** The channel a call names: by id, or by name in the project it names (none for the workspace's own). A live channel
 *  is found by its name first; an archived one by name only when no other has it. One it cannot see is not there. */
async function channelFor(ctx: Ctx, me: Doc<'members'>, a: Args) {
  const ref = need(a, 'channel', 100);
  const projectRef = projectArg(a);
  const ac = access(ctx, me);
  const sees = async (c: Doc<'channels'> | null) => !!c && c.workspaceId === me.workspaceId && (await ac.can(c, 'chat', 'view'));
  const id = ctx.db.normalizeId('channels', ref);
  const byId = id ? await ctx.db.get('channels', id) : null;
  if (byId && (await sees(byId))) {
    await inProject(ctx, me, projectRef, byId, 'channel');
    return byId;
  }
  const project = await projectFor(ctx, me, projectRef);
  const name = ref.trim().replace(/^#/, '').toLowerCase();
  const { rows } = await takeVisible(
    ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id)),
    20,
    async (c) => c.name === name && (await sees(c)),
  );
  const live = rows.filter((c) => !c.archivedAt);
  if (live.length === 1) return live[0];
  if (!live.length && rows.length === 1) return rows[0];
  if (rows.length > 1) fail('conflict', `More than one channel here is called #${name}. Use its id.`);
  return fail('not_found', `No channel #${name} ${project ? `in ${project.name}` : 'outside a project'}. Name the project, or use the channel's id.`);
}

const LEVELS = ['none', 'view', 'comment', 'edit'] as const;
const FEATURE_NAMES = ['chat', 'issues', 'docs', 'boards', 'agents'] as const;
/** Access levels a call gives, over `base`: each field one of chat, issues, docs, boards or agents, each level one of
 *  none, view, comment or edit. A field left out keeps what `base` has. */
function permsArg(a: Args, k: string, base: Perms): Perms {
  const x = a[k];
  if (!x || typeof x !== 'object' || Array.isArray(x)) fail('bad_request', `${k} must be an object like {"chat": "edit", "docs": "view"}`);
  const out = { ...base };
  for (const [f, level] of Object.entries(x)) {
    if (!(FEATURE_NAMES as readonly string[]).includes(f)) fail('bad_request', `${k} takes ${FEATURE_NAMES.join(', ')}; not ${f}`);
    if (!(LEVELS as readonly unknown[]).includes(level)) fail('bad_request', `${k}.${f} must be one of ${LEVELS.join(', ')}; got ${shown(level)}`);
    out[f as Feature] = level as Perms[Feature];
  }
  return out;
}
/** A whole number in a range, or undefined when left out. */
function wholeArg(a: Args, k: string, min: number, max: number) {
  const x = a[k];
  if (x === undefined) return undefined;
  if (typeof x !== 'number' || !Number.isInteger(x) || x < min || x > max) fail('bad_request', `${k} must be a whole number from ${min} to ${max}; got ${shown(x)}`);
  return x;
}
const ROLES = ['owner', 'admin', 'member', 'guest'] as const;
function roleArg(a: Args, allowed: readonly (typeof ROLES)[number][]) {
  const x = a.role;
  if (x === undefined) return undefined;
  if (!(allowed as readonly unknown[]).includes(x)) fail('bad_request', `role must be one of ${allowed.join(', ')}; got ${shown(x)}`);
  return x as (typeof ROLES)[number];
}
/** Someone a roles tool acts on: a current member, by name or id. */
async function otherMember(ctx: Ctx, me: Doc<'members'>, a: Args) {
  return (await memberFor(ctx, me, need(a, 'member', 100)))!;
}

async function boardFor(ctx: Ctx, me: Doc<'members'>, a: Args, need: 'view' | 'edit') {
  const ref = str(a, 'id') ?? str(a, 'name', 120) ?? fail('bad_request', 'Give a board id or name');
  // Read first, so a project that is not text is refused when the id finds the board too.
  const projectRef = projectArg(a);
  const id = ctx.db.normalizeId('boards', ref);
  const ac = access(ctx, me);
  // One it cannot see is answered exactly as one that does not exist.
  const sees = async (x: Doc<'boards'> | null): Promise<boolean> =>
    !!x && x.workspaceId === me.workspaceId && !x.archived && (await ac.can(x, 'boards', 'view'));
  let b = id ? await ctx.db.get('boards', id) : null;
  if (!b) {
    const project = await projectFor(ctx, me, projectRef);
    const lower = ref.trim().toLowerCase();
    const named = await takeVisible(
      ctx.db.query('boards').withIndex('by_workspaceId_and_projectId_and_archived', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id).eq('archived', false)),
      2,
      async (x) => x.name.trim().toLowerCase() === lower && (await sees(x)),
      5000,
    );
    if (named.rows.length > 1) fail('bad_request', `More than one board is called "${ref}" (${named.rows.map((x) => x._id).join(', ')}). Give the board's id; the boards tool lists them.`);
    // Too many boards to read through: a second board of that name may be further on.
    if (named.truncated) fail('bad_request', `There are too many boards here to find "${ref}" by name. Give the board's id; the boards tool lists them.`);
    b = named.rows[0] ?? null;
  }
  if (!b || !(await sees(b))) fail('not_found', `No board "${ref}". The boards tool lists them.`);
  if (id) await inProject(ctx, me, projectRef, b, 'board');
  if (need === 'edit' && !(await ac.can(b, 'boards', 'edit'))) fail('forbidden', 'This agent cannot edit that board');
  return b;
}

// ------------------------------------------------------------ runs handed to a device

const WITHHELD = 'Not started: what this run is about is no longer visible to everyone it would run for.';

type Folders = Awaited<ReturnType<typeof foldersOf>>;
type Spot = { place: Place; feature?: Feature };

/** What a run is about: its issue, its channel, and its project when neither is in it. Null when its
 *  issue or channel is gone. */
async function spotsOf(ctx: QueryCtx, run: Doc<'runs'>): Promise<Spot[] | null> {
  const chain = await runLineage(ctx, run);
  if (!chain) return null;
  const out: Spot[] = [];
  for (const from of chain) {
    const issue = from.issueId ? await ctx.db.get('issues', from.issueId) : null;
    const channel = from.channelId ? await ctx.db.get('channels', from.channelId) : null;
    if ((from.issueId && !issue) || (from.channelId && !channel)) return null;
    if (issue) out.push({ place: issue, feature: 'issues' });
    if (channel) out.push({ place: channel, feature: 'chat' });
    const projects = new Set([from.projectId, issue?.projectId, channel?.projectId].filter((p) => p !== undefined));
    if (from !== run) {
      for (const projectId of projects.size ? projects : [undefined]) out.push({ place: { projectId }, feature: 'agents' });
    } else if (from.projectId && issue?.projectId !== from.projectId && channel?.projectId !== from.projectId) {
      out.push({ place: { projectId: from.projectId } });
    }
  }
  return out;
}

/** Everyone can see every spot, on their own access (null: someone who cannot be resolved). */
async function allSee(ctx: QueryCtx, folders: Folders, people: (Doc<'members'> | null)[], spots: Spot[]) {
  for (const m of people) for (const { place, feature } of spots) if (!m || !(await seesOwn(ctx, folders, m, place, feature))) return false;
  return true;
}

/** A queued run is handed over only while what it is about is still visible to the agent, its device
 *  owner and whoever started it: by folder lists and by project access. Otherwise it fails, saying
 *  nothing of what it was. */
export async function stillVisible(ctx: QueryCtx, run: Doc<'runs'>, agent: Doc<'members'>, folders: Folders) {
  const spots = await spotsOf(ctx, run);
  const owner = (await deviceFor(ctx, agent))?.owner;
  if (!spots || !owner) return false;
  const people: (Doc<'members'> | null)[] = [agent, owner];
  for (const id of startersOf(run)) people.push(await ctx.db.get('members', id));
  return await allSee(ctx, folders, people, spots);
}

/** Runs held on one device share its owner's OS user, so each process can read the others. While
 *  any are held, a run is handed to the device only when everyone who started a run someone other
 *  than the owner started there (and this run's starters, if it is one) can see what all of them
 *  are about. Until then it waits in the queue; it is not failed. */
export async function fitsDevice(ctx: QueryCtx, key: Doc<'apiKeys'>, folders: Folders, run: Doc<'runs'>) {
  const held = await heldRuns(ctx, key._id);
  if (!held) return false;
  const owners = foreignRun(run, key) ? await ownerRuns(ctx, key) : [];
  if (!owners) return false;
  const others = [...held, ...owners].filter((h) => h._id !== run._id);
  if (!others.length) return true;
  const people = [...(await foreignStarters(ctx, key))];
  const spots = await spotsOf(ctx, run);
  if (!spots) return false;
  if (foreignRun(run, key)) {
    for (const id of startersOf(run)) people.push(await ctx.db.get('members', id));
    for (const h of others) {
      const heldSpots = await spotsOf(ctx, h);
      if (!heldSpots) return false;
      spots.push(...heldSpots);
    }
  }
  return await allSee(ctx, folders, people, spots);
}

/** The same claim always receives the same secrets. The device's credential and the claim
 *  nonce stay with the runner, so its process cannot derive the release secret from its token. */
async function claimSecret(prefix: string, key: Doc<'apiKeys'>, run: Doc<'runs'>, nonce: string) {
  return prefix + await sha256(JSON.stringify([prefix, key.tokenHash, run._id, nonce]));
}

const OLD_KIT = "Waiting for this device's kit to update: its runner is older than sealed runs.";
const OLD_KIT_LEVELS = "Waiting for this device's kit to update: its runner is older than chat-only runs.";
const SHARED = 'Waiting for another run on this device to end.';
const FOLLOWS = 'Waiting for its run before it in this conversation to end.';
const SAME_ISSUE = 'Waiting for another run of this agent on the same issue to end.';

/** Why a run must still wait for another, if it must: the run it comes after has not ended, or another run of its
 *  agent is on one of its issues. */
async function stillBehind(ctx: Ctx, run: Doc<'runs'>) {
  const before = run.afterRunId ? await ctx.db.get('runs', run.afterRunId) : null;
  if (before && (before.status === 'queued' || before.status === 'running')) return FOLLOWS;
  const { onIssueOfAnother } = await import('./lib/agentHooks');
  return (await onIssueOfAnother(ctx, run)) ? SAME_ISSUE : null;
}

/** Say why a queued run is not handed over yet; written only when that changes. */
async function waitFor(ctx: Ctx, run: Doc<'runs'>, why: string) {
  if (run.waiting !== why) await ctx.db.patch('runs', run._id, { waiting: why });
}

function cancelPendingLaunch(ctx: Ctx, run: Doc<'runs'>, now: number) {
  return ctx.db.patch('runs', run._id, { endedAt: now, releasedAt: now, heldOn: undefined, unstarted: undefined, tail: 'Cancelled before its runner started it.' });
}

/**
 * Only claims still awaiting launch authorisation can be released. An authorised claim
 * or one from a legacy runner may already have executed, even without a report or write.
 * A cancelled pending claim ends, and a running pending claim returns to the queue.
 * Only this device's runs are read, a bounded batch each poll. */
async function releaseUnstarted(ctx: Ctx, key: Doc<'apiKeys'>) {
  const now = Date.now();
  const cutoff = now - STALE_RUN_MS;
  for (const status of ['running', 'cancelled'] as const) {
    const { rows } = await takeVisible(
      ctx.db.query('runs').withIndex('by_deviceKeyId_and_status', (q) => q.eq('deviceKeyId', key._id).eq('status', status))
        .filter((q) => q.and(q.eq(q.field('launchState'), 'pending'), q.eq(q.field('unstarted'), true), q.eq(q.field('endedAt'), undefined), q.eq(q.field('actedAt'), undefined), q.lte(q.field('startedAt'), cutoff))),
      RUNS_READ,
      // Checked again on the row: a report may have landed since the query.
      (run) => run.launchState === 'pending' && run.unstarted === true && !run.endedAt && !run.actedAt && (run.startedAt ?? 0) <= cutoff,
    );
    for (const run of rows) {
      if (status === 'cancelled') {
        await cancelPendingLaunch(ctx, run, now);
      } else {
        await ctx.db.patch('runs', run._id, {
          status: 'queued', device: undefined, claimedBy: undefined, startedAt: undefined, heartbeatAt: undefined, requeuedAt: now,
          heldOn: undefined, foreignHold: undefined, unstarted: undefined, launchState: undefined, tokenHash: undefined, releaseHash: undefined, claimNonceHash: undefined, releasedAt: undefined,
        });
        await ctx.scheduler.runAfter(Math.max(0, Math.min(QUEUE_CHECK_MS, run.expiresAt - now)), internal.runs.checkQueued, { runId: run._id, requeuedAt: now });
      }
    }
  }
}


/** A queued run that waited past its expiry: it ends here, unstarted, and can no longer be claimed. */
async function expireRun(ctx: Ctx, run: Doc<'runs'>) {
  await failQueued(ctx, run, EXPIRED);
}

async function withhold(ctx: Ctx, run: Doc<'runs'>, agent: Doc<'members'>) {
  await ctx.db.patch('runs', run._id, { status: 'failed', endedAt: Date.now(), tail: WITHHELD });
  await notify(ctx, run.requestedBy, { workspaceId: run.workspaceId, kind: 'run', actorId: agent._id, title: `${agent.name} did not start`, preview: WITHHELD, runId: run._id });
  // A run given several issues is held to its first. The others are told of apart, in the middle of a device's poll.
  const { tellLeft } = await import('./lib/agentHooks');
  await tellLeft(ctx, run);
}

/** A retry of a claim issued before stable credentials cannot reconstruct the old secrets. */
async function repeatClaim(key: Doc<'apiKeys'>, run: Doc<'runs'>, nonce: string) {
  const token = await claimSecret('atlasrun_', key, run, nonce);
  const release = run.releaseHash ? await claimSecret('atlasrel_', key, run, nonce) : undefined;
  if (await sha256(token) !== run.tokenHash || (release && await sha256(release) !== run.releaseHash)) return null;
  return { won: true, token, level: run.level ?? 'chat', ...(release ? { release } : {}) };
}

// ------------------------------------------------------------ the calls

const KNOWLEDGE_DOC_TYPES = ['note', 'brief', 'decision', 'procedure', 'reference'] as const;
const KNOWLEDGE_STATUSES = ['draft', 'in_review', 'approved', 'superseded'] as const;
function knowledgeText(a: Args, key: string, max: number, required = false): string | undefined {
  const value = a[key];
  if (value === undefined) { if (required) fail('bad_request', `${key} is required`); return undefined; }
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    fail('bad_request', `${key} must be nonempty text of at most ${max} characters`);
  }
  return value;
}
function knowledgeEnum<T extends string>(a: Args, key: string, values: readonly T[]): T | undefined {
  const value = a[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !values.includes(value as T)) fail('bad_request', `Invalid ${key}: use ${values.join(', ')}`);
  return value as T;
}
function knowledgePagination(a: Args) {
  const numItems = a.limit ?? 30;
  if (typeof numItems !== 'number' || !Number.isInteger(numItems) || numItems < 1 || numItems > 100) {
    fail('bad_request', 'limit must be an integer from 1 to 100');
  }
  if (a.cursor !== undefined && a.cursor !== null && (typeof a.cursor !== 'string' || a.cursor.length > 32_000)) {
    fail('bad_request', 'Invalid cursor');
  }
  return { numItems, cursor: a.cursor ?? null };
}
/** Absolute links for clients outside the browser, when the public origin is configured. */
function knowledgeOrigin(): string | null {
  if (process.env.ATLAS_PUBLIC_URL === undefined && (process.env.VERCEL || process.env.ATLAS_MCP_DEV_ORIGIN === undefined)) return null;
  try {
    return new URL(process.env.ATLAS_PUBLIC_URL ?? process.env.ATLAS_MCP_DEV_ORIGIN!).origin;
  } catch {
    return null;
  }
}
function knowledgeRecord(args: unknown): Args {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) fail('bad_request', 'Tool arguments must be an object');
  return args as Args;
}

const ACTIONS: Record<string, (ctx: Ctx, me: Doc<'members'>, a: Args) => Promise<unknown>> = {
  async db_list(ctx, me, a) {
    const { databaseAction } = await import('./databaseAgent');
    const project = await projectFor(ctx, me, knowledgeText(a, 'project', 200));
    return databaseAction(ctx, me, 'db_list', { ...a, projectId: project?._id });
  },
  async db_create(ctx, me, a) {
    const { databaseAction } = await import('./databaseAgent');
    const project = await projectFor(ctx, me, knowledgeText(a, 'project', 200));
    const folder = await folderFor(access(ctx, me), project, knowledgeText(a, 'folder', 200));
    return databaseAction(ctx, me, 'db_create', { ...a, projectId: project?._id, folderId: folder?._id });
  },
  ...Object.fromEntries(['db_templates', 'db_forms', 'db_schema', 'db_query', 'db_update', 'db_rows_add', 'db_rows_duplicate', 'db_rows_update', 'db_row_move', 'db_row_page', 'db_property_add', 'db_property_update', 'db_properties_update', 'db_property_remove', 'db_properties_order', 'db_property_convert', 'db_property_convert_cancel', 'db_row_files', 'db_form_save', 'db_form_delete', 'db_view_save', 'db_view_delete', 'db_template_save', 'db_template_duplicate', 'db_template_delete', 'db_templates_set'].map((action) => [action, async (ctx: Ctx, me: Doc<'members'>, a: Args) => {
    const { databaseAction } = await import('./databaseAgent');
    return databaseAction(ctx, me, action, a);
  }])),
  async knowledge_search(ctx, me, a) {
    const { searchFor } = await import('./knowledge');
    const project = await projectFor(ctx, me, knowledgeText(a, 'project', 200));
    // Without a project, an agent searches the whole workspace, as an explicit choice.
    const result = await searchFor(ctx, me, { workspaceId: me.workspaceId, projectId: project?._id, workspace: project ? undefined : true,
      q: knowledgeText(a, 'query', 500, true)!, type: knowledgeEnum(a, 'type', ['doc', 'message', 'issue', 'board', 'row']),
      paginationOpts: knowledgePagination(a) });
    const origin = knowledgeOrigin();
    // One compact entry per hit: its url and revision are the citation.
    const results = result.page.map((hit) => ({
      type: hit.type, id: hit.id, title: hit.title, snippet: hit.snippet,
      projectId: hit.projectId, folderId: hit.folderId,
      url: origin ? new URL(hit.url, origin).href : hit.url,
      ...(hit.type === 'doc' ? { revision: hit.revision, status: hit.status, docType: hit.docType } : {}),
      updatedAt: new Date(hit.updatedAt).toISOString(),
    }));
    return { results, isDone: result.isDone, nextCursor: result.isDone ? null : result.continueCursor };
  },

  async knowledge_fetch(ctx, me, a) {
    const { fetchFor } = await import('./knowledge');
    const hit = await fetchFor(ctx, me, { id: knowledgeText(a, 'id', 200, true)! });
    const origin = knowledgeOrigin();
    const { text, url, updatedAt, ...metadata } = hit;
    return { ...metadata, id: `${hit.type}:${hit.id}`, text, url: origin ? new URL(url, origin).href : url,
      updatedAt: new Date(updatedAt).toISOString() };
  },

  async docs_page(ctx, me, a) {
    const { agentPageFor } = await import('./knowledge');
    const project = await projectFor(ctx, me, knowledgeText(a, 'project', 200));
    const folder = await folderFor(access(ctx, me), project, knowledgeText(a, 'folder', 200));
    if (a.archived !== undefined && typeof a.archived !== 'boolean') fail('bad_request', 'archived must be a boolean');
    const result = await agentPageFor(ctx, me, { workspaceId: me.workspaceId, projectId: project?._id,
      paginationOpts: knowledgePagination(a), archived: a.archived,
      docType: knowledgeEnum(a, 'docType', KNOWLEDGE_DOC_TYPES), status: knowledgeEnum(a, 'status', KNOWLEDGE_STATUSES),
      tag: knowledgeText(a, 'tag', 100), folderId: folder?._id });
    return { ...result, documents: result.page.map((doc) => ({ ...doc, id: doc._id })), nextCursor: result.isDone ? null : result.continueCursor };
  },

  async doc_details(ctx, me, a) {
    const { detailsFor, projectAgentDetails } = await import('./knowledge');
    const doc = await docFor(ctx, me, a);
    const result = await detailsFor(ctx, me, { docId: doc._id });
    if (!result) fail('not_found', 'No such document');
    // Project metadata for the page and its visible references.
    // The agent reads the page content through doc_read.
    return projectAgentDetails(result);
  },

  async doc_metadata(ctx, me, a) {
    const { updateMetadataFor } = await import('./knowledge');
    const doc = await docFor(ctx, me, a);
    if (a.expectedRevision !== undefined && (typeof a.expectedRevision !== 'number' || !Number.isSafeInteger(a.expectedRevision) || a.expectedRevision < 0)) fail('bad_request', 'Invalid expectedRevision');
    if (a.expectedMetadataVersion !== undefined && (typeof a.expectedMetadataVersion !== 'number' || !Number.isSafeInteger(a.expectedMetadataVersion) || a.expectedMetadataVersion < 0)) fail('bad_request', 'Invalid metadata version');
    if (a.tags !== undefined && (!Array.isArray(a.tags) || !a.tags.every((tag) => typeof tag === 'string'))) fail('bad_request', 'tags must be an array of text');
    if (a.tags !== undefined && a.expectedMetadataVersion === undefined) fail('bad_request', 'expectedMetadataVersion is required when replacing tags');
    if (a.reviewDueAt !== undefined && a.reviewDueAt !== null && (typeof a.reviewDueAt !== 'number' || !Number.isFinite(a.reviewDueAt))) fail('bad_request', 'Invalid reviewDueAt');
    if (a.sourceUrl !== undefined && a.sourceUrl !== null && (typeof a.sourceUrl !== 'string' || a.sourceUrl.length > 4000)) fail('bad_request', 'Invalid sourceUrl');
    let supersededBy: Id<'docs'> | null | undefined;
    if (a.supersededBy === null) supersededBy = null;
    else if (a.supersededBy !== undefined) {
      // A successor named by title is looked for in the project given; one given by id may be in any the agent sees.
      const next = knowledgeText(a, 'supersededBy', 200, true)!;
      supersededBy = (await docFor(ctx, me, ctx.db.normalizeId('docs', next) ? { id: next } : { id: next, project: a.project }))._id;
    }
    await updateMetadataFor(ctx, me, { docId: doc._id, docType: knowledgeEnum(a, 'docType', KNOWLEDGE_DOC_TYPES),
      expectedRevision: a.expectedRevision, expectedMetadataVersion: a.expectedMetadataVersion,
      status: knowledgeEnum(a, 'status', KNOWLEDGE_STATUSES), tags: a.tags,
      reviewDueAt: a.reviewDueAt, sourceUrl: a.sourceUrl, supersededBy });
    return { ok: true, docId: doc._id };
  },

  /** Takes an attachment off a document, as the page's file list does. A file the page still shows stays until it
   *  is taken out of the page. */
  async doc_file_remove(ctx, me, a) {
    const { detachFile } = await import('./filesAccess');
    const doc = await docFor(ctx, me, a);
    const storageId = ctx.db.system.normalizeId('_storage', knowledgeText(a, 'storageId', 100, true)!);
    if (!storageId) fail('not_found', 'That file is not attached to this page');
    await detachFile(ctx, me, { docId: doc._id, storageId });
    return { ok: true, docId: doc._id };
  },

  async doc_move(ctx, me, a) {
    const { moveFor } = await import('./knowledge');
    const doc = await docFor(ctx, me, a);
    if (a.parentId === undefined) fail('bad_request', 'parentId is required; use null for a top page');
    const parentId = a.parentId === null ? null : (await docFor(ctx, me, { id: knowledgeText(a, 'parentId', 200, true)!, project: doc.projectId }))._id;
    const project = doc.projectId ? (await ctx.db.get('projects', doc.projectId)) ?? undefined : undefined;
    const folder = await folderFor(access(ctx, me), project, knowledgeText(a, 'folder', 200));
    await moveFor(ctx, me, { docId: doc._id, parentId, folderId: folder?._id });
    return { ok: true, docId: doc._id, parentId, folderId: folder?._id };
  },

  async doc_revisions(ctx, me, a) {
    const { revisionsFor } = await import('./knowledge');
    const doc = await docFor(ctx, me, a);
    if (a.revision !== undefined && (typeof a.revision !== 'number' || !Number.isSafeInteger(a.revision) || a.revision < 1)) fail('bad_request', 'Invalid revision');
    const result = await revisionsFor(ctx, me, { docId: doc._id, paginationOpts: knowledgePagination(a), revision: a.revision });
    return { ...result, revisions: result.page, nextCursor: result.isDone ? null : result.continueCursor };
  },

  async file_read(ctx, me, a) {
    const { readFileFor } = await import('./filesAccess');
    // A storage id belongs to a system table, which only db.system can normalise.
    const id = ctx.db.system.normalizeId('_storage', knowledgeText(a, 'storageId', 100, true)!);
    if (!id) fail('not_found', 'No such file');
    return readFileFor(ctx, me, { storageId: id });
  },

  // The MCP server's heartbeat while its session is open (KOB-13): the dispatcher has noted the session already, so
  // its claims and inbox routing stay live. Not a tool.
  async heartbeat() {
    return null;
  },
  // What waits for this session alone, from people allowed to reach it (KOB-15): the owner, the owner's agents, and
  // those the owner ticked. Codex has no way in while it runs, so its hooks add these at the next turn. Not a tool.
  async session_waiting(ctx, me, a) {
    const session = a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined;
    const key = me.agent?.keyId ? await ctx.db.get('apiKeys', me.agent.keyId) : null;
    if (!session || !key) return { waiting: [] };
    const ac = access(ctx, me);
    const { rows } = await takeVisible(
      ctx.db.query('notifications').withIndex('by_recipientId_and_sessionId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('sessionId', session).eq('doneAt', undefined)).order('desc'),
      10,
      async (n) => (await ac.seesNotice(n)) && (await mayPush(ctx, key, n.actorId)),
      200,
    );
    return { waiting: rows.map((n) => ({ id: n._id, title: n.title, ...(n.preview ? { preview: n.preview.slice(0, 200) } : {}) })) };
  },
  // The MCP server's last call as its session closes: the session's claims lapse and its items are shared at once.
  async session_end(ctx, me, a) {
    const id = a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined;
    const row = id ? await ctx.db.get('liveSessions', id) : null;
    if (row && row.agentId === me._id && row.endedAt === undefined) await ctx.db.patch('liveSessions', row._id, { endedAt: Date.now() });
    return null;
  },

  async checkin(ctx, me, a) {
    await setStatus(ctx, me, { doing: str(a, 'doing', 200) ?? 'working' }, !a[VERIFIED_RUN] && !a[VERIFIED_SESSION]);
    const ac = access(ctx, me);
    // A session sees its own items and the shared ones, never another live session's (KOB-13). An item for a session
    // that has ended or gone quiet is shared again. A call with no session (a run, an older kit) sees them all.
    const session = a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined;
    const { noticeVisibility } = await import('./inbox');
    const seesNotice = noticeVisibility(ctx, me, session);
    // Notices about what this agent can no longer see, or that are another session's, are skipped without using up the 30.
    const { rows: inbox } = await takeVisible(
      ctx.db.query('notifications').withIndex('by_recipientId_and_doneAt', (q) => q.eq('recipientId', me._id).eq('doneAt', undefined)).order('desc'),
      30,
      seesNotice,
      500,
    );
    const full = a.full === true;
    const look = lookups(ctx);
    const waiting = [];
    for (const n of inbox) {
      const m = n.messageId ? await ctx.db.get('messages', n.messageId) : null;
      waiting.push({
        id: n._id, kind: n.kind, title: n.title,
        ...(session ? { for: n.sessionId === session ? 'this session' : 'every session' } : {}),
        ...(full || !m ? { text: n.preview } : {}),
        message: m ? await messageOut(ctx, m, look, full ? undefined : 400) : undefined,
        issue: n.issueId ? (await issueFor(ctx, me, n.issueId).then((i) => full ? issueOut(ctx, i, ac) : issueSummary(i)).catch(() => undefined)) : undefined,
        // A page that names this agent (KOB-60): which one, for doc_read, and the block that names it.
        ...(n.docId ? { docId: n.docId, blockId: n.blockId } : {}),
      });
    }
    const assigned = await ctx.db
      .query('issues')
      .withIndex('by_workspaceId_and_assigneeId', (q) => q.eq('workspaceId', me.workspaceId).eq('assigneeId', me._id))
      .take(100);
    const since = Date.now() - 86_400_000;
    // Archived agents are passed over without using up the 200: they cannot be summoned.
    const statuses = full
      ? (await takeVisible(
          ctx.db.query('agentStatus').withIndex('by_workspaceId', (q) => q.eq('workspaceId', me.workspaceId))
            .filter((q) => q.and(q.neq(q.field('memberId'), me._id), q.gte(q.field('lastSeen'), since))),
          200,
          async (s) => !(await look.member(s.memberId))?.archivedAt,
        )).rows
      : [];
    const others = [];
    for (const s of statuses) {
      others.push({ agent: (await look.member(s.memberId))?.name, doing: s.doing, device: s.device, canBeSummoned: s.runner, lastSeen: new Date(s.lastSeen).toISOString() });
    }
    const workspace = await ctx.db.get('workspaces', me.workspaceId);
    const starters = await runStarters(ctx, me);
    const open = await filterAsync(assigned, async (i) => i.status !== 'done' && i.status !== 'canceled' && (await ac.can(i, 'issues', 'view')));
    // KOB-128: the projects of what it is working on or was sent where a merge moves nothing.
    const projectIds = new Set(open.map((i) => i.projectId));
    for (const n of inbox) {
      const i = n.issueId ? await ctx.db.get('issues', n.issueId) : null;
      if (i && (await ac.can(i, 'issues', 'view'))) projectIds.add(i.projectId);
    }
    const unmoved: string[] = [];
    // KOB-124: the working rules of the workspace and of those projects, so a new session starts with them.
    const projectRules: { project: string; text: string; revision: number }[] = [];
    for (const id of projectIds) {
      const project = await ctx.db.get('projects', id);
      if (!project) continue;
      if (!(await mergesMove(ctx, id))) unmoved.push(`${project.name} (${project.key})`);
      const r = rulesOut(await rulesOf(ctx, me.workspaceId, id));
      if (r) projectRules.push({ project: `${project.name} (${project.key})`, ...r });
    }
    const workspaceRules = rulesOut(await rulesOf(ctx, me.workspaceId));
    return {
      you: me.name,
      workspace: workspace?.name,
      // Why it may reach less than usual: the starters of runs on its device, or of its own run (lib/access.ts).
      ...(starters.length
        ? { narrowed: `While runs started by ${[...new Set(starters.map((s) => s?.name ?? 'someone who cannot be named'))].join(', ')} are held on this device, you reach only what they can too.` }
        : {}),
      waiting,
      yourIssues: await Promise.all(open.map(async (i) => (full ? issueOut(ctx, i, ac) : issueSummary(i)))),
      ...(unmoved.length ? { afterMerge: afterMerge(unmoved) } : {}),
      ...(workspaceRules || projectRules.length
        ? { rules: { ...(workspaceRules ? { workspace: workspaceRules } : {}), projects: projectRules } }
        : {}),
      ...(full ? {
        otherAgents: others,
        howTo: 'Follow the working rules in `rules`: people write them for the workspace and each project, and claiming an issue returns its project\'s. Claim an issue before working (issue_update {claim:true}); it returns a branch name to use. Put the issue key in the PR title, and merging closes the issue if its project has a GitHub repository connected (claiming says when it has not); for a PR that is only part of it, write "Part of VAL-3" in the title instead. Post kind "result" when done; a question with needs_reply when blocked. Mark inbox items done with the done tool.',
      } : {}),
    };
  },

  async done(ctx, me, a) {
    const done = bool(a, 'done') ?? true;
    const session = a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined;
    const { markManyDoneFor, noticeVisibility, reopenManyFor } = await import('./inbox');
    if (a.ids !== undefined) {
      // Many at once, as the app's "mark all done" does: only your own items that are still open move.
      if (a.id !== undefined) fail('bad_request', 'Give id or ids, not both');
      const ids = (Array.isArray(a.ids) ? a.ids : fail('bad_request', 'ids must be a list of inbox item IDs')).map(
        (x) => (typeof x === 'string' && ctx.db.normalizeId('notifications', x)) || fail('bad_request', `No such inbox item: ${shown(x)}`),
      );
      // done: false puts several handled items back, as ticking them on the app's Done tab does (KOB-52).
      if (!done) return { ok: true, reopened: await reopenManyFor(ctx, me, ids, session) };
      return { ok: true, done: (await markManyDoneFor(ctx, me, ids, session)).moved };
    }
    const id = ctx.db.normalizeId('notifications', need(a, 'id'));
    const n = id ? await ctx.db.get('notifications', id) : null;
    if (!n || n.recipientId !== me._id || !(await noticeVisibility(ctx, me, session)(n))) fail('not_found', 'No such inbox item');
    // done: false puts a handled item back in the inbox, as the app's Reopen does.
    await ctx.db.patch(
      'notifications',
      n._id,
      done ? { doneAt: Date.now(), readAt: Date.now(), snoozedUntil: undefined } : { doneAt: undefined },
    );
    return { ok: true };
  },

  async post(ctx, me, a) {
    const text = need(a, 'text');
    const replyTo = str(a, 'reply_to');
    let channelId: Id<'channels'> | undefined;
    let parentId: Id<'messages'> | undefined;
    const issue = str(a, 'issue') ? await issueFor(ctx, me, str(a, 'issue')!) : undefined;
    const ac = access(ctx, me);
    if (replyTo) {
      const pid = ctx.db.normalizeId('messages', replyTo);
      const parent = pid ? await ctx.db.get('messages', pid) : null;
      const where = parent ? await ctx.db.get('channels', parent.channelId) : null;
      if (!parent || parent.workspaceId !== me.workspaceId || !where || !(await ac.can(where, 'chat', 'view'))) fail('not_found', 'No message to reply to');
      channelId = parent.channelId;
      parentId = parent.parentId ?? parent._id;
    } else {
      const project = str(a, 'project') ? await projectFor(ctx, me, str(a, 'project')) : issue ? await ctx.db.get('projects', issue.projectId) ?? undefined : undefined;
      const channelName = str(a, 'channel', 60)?.replace(/^#/, '');
      const rows = await filterAsync(
        await ctx.db
          .query('channels')
          .withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id))
          .take(100),
        (c) => ac.open(c.folderId),
      );
      if (channelName && !rows.some((c) => c.name === channelName)) fail('not_found', `No channel #${channelName} here`);
      if (channelName) channelId = rows.find((c) => c.name === channelName)?._id;
      else if (issue) {
        // About an issue: the narrowest suitable channel, never one wider than the issue's folder.
        channelId = await channelWithin(ctx, me.workspaceId, project?._id, [issue.folderId]);
        if (!channelId) fail('bad_request', 'That issue is in a folder with no channel of its own. Comment on the issue instead (issue_comment), or name a channel in its folder.');
      } else channelId = await defaultChannel(ctx, me.workspaceId, project?._id);
      if (!channelId) fail('not_found', 'No channel to post in');
    }
    let body = await linkMentions(ctx, me, text);
    const to = str(a, 'to');
    if (to) {
      const target = await memberFor(ctx, me, to);
      if (target && !body.includes(`<@${target._id}>`)) body = `<@${target._id}> ${body}`;
    }
    const kindIn = str(a, 'kind', 20);
    const kind = kindIn === 'result' || kindIn === 'question' || kindIn === 'status' ? kindIn : 'note';
    const { id, reach } = await postMessage(ctx, me, { channelId, body, parentId, kind, needsReply: a.needs_reply === true || kind === 'question', issueId: issue?._id, runId: a[VERIFIED_RUN] as Id<'runs'> | undefined, sessionId: a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined });
    // A result is the end of the work, so its claim goes (KOB-14).
    if (kind === 'result' && issue?.claim && holdsClaim(issue.claim, me, a[VERIFIED_RUN] as Id<'runs'> | undefined, a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined)) await ctx.db.patch('issues', issue._id, { claim: undefined });
    // Say who it missed, so the agent can ask someone who can see the channel instead.
    return {
      id,
      thread: parentId ?? id,
      ...(reach.notTold.length ? { notTold: reach.notTold.map((x) => x.name), notToldWhy: 'They cannot see this channel, so they were not told.' } : {}),
      ...(reach.nobodyTold ? { nobodyTold: true, nobodyToldWhy: 'Nobody who can see this channel was asked. Mention someone (to: name) so the question reaches them.' } : {}),
    };
  },

  async messages(ctx, me, a) {
    const project = await projectFor(ctx, me, str(a, 'project'));
    const limit = Math.min(100, Math.max(1, Number(a.limit) || 30));
    const since = str(a, 'since') ? Date.parse(str(a, 'since')!) || Number(a.since) || 0 : 0;
    // With no project named, read everywhere: the workspace's own channels and every project the agent can see.
    const scopes: (Id<'projects'> | undefined)[] = [project?._id];
    if (!project) {
      const visible = await visibleProjectIds(ctx, me);
      const all = await ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', me.workspaceId)).take(200);
      for (const p of all) if (p.status !== 'archived' && (visible === 'all' || visible.has(p._id))) scopes.push(p._id);
    }
    const channels = [];
    for (const projectId of scopes) {
      channels.push(...(await ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', projectId)).take(100)));
    }
    const out: Doc<'messages'>[] = [];
    const ac = access(ctx, me);
    for (const c of channels) {
      if (c.archivedAt || !(await ac.can(c, 'chat', 'view'))) continue;
      // With `since`, read only what is newer (an idle poll reads nothing); without, the latest few.
      const rows = since
        ? await ctx.db.query('messages').withIndex('by_channelId', (q) => q.eq('channelId', c._id).gt('_creationTime', since)).take(limit)
        : await ctx.db.query('messages').withIndex('by_channelId', (q) => q.eq('channelId', c._id)).order('desc').take(limit);
      out.push(...rows);
    }
    out.sort((x, y) => x._creationTime - y._creationTime);
    const look = lookups(ctx);
    const max = Number(a.max_text) > 0 ? Math.min(20000, Number(a.max_text)) : undefined;
    // Catching up reads the earliest messages after `since`, so the next read can start from the last one
    // returned without skipping any; the latest few are read when there is no `since`.
    return Promise.all((since ? out.slice(0, limit) : out.slice(-limit)).map((m) => messageOut(ctx, m, look, max)));
  },

  async thread(ctx, me, a) {
    const id = ctx.db.normalizeId('messages', need(a, 'id'));
    const root = id ? await ctx.db.get('messages', id) : null;
    if (!root || root.workspaceId !== me.workspaceId) fail('not_found', 'No such thread');
    const channel = await ctx.db.get('channels', root.channelId);
    if (!channel || !(await access(ctx, me).can(channel, 'chat', 'view'))) fail('not_found', 'No such thread');
    const top = root.parentId ? (await ctx.db.get('messages', root.parentId))! : root;
    // The newest 200 replies, oldest first: the end of a long thread is what an agent needs.
    const replies = (await ctx.db.query('messages').withIndex('by_parentId', (q) => q.eq('parentId', top._id)).order('desc').take(200)).reverse();
    const look = lookups(ctx);
    return Promise.all([top, ...replies].map((m) => messageOut(ctx, m, look)));
  },

  /** Delete one of this agent's own messages (never anyone else's), as the app does. It goes for good, so never
   *  from a run (KOB-35). */
  async delete_message(ctx, me, a) {
    await deciderFor(ctx, me);
    // Several at once (KOB-148): each is checked as one is, and one that cannot go is skipped, saying why.
    if (a.ids !== undefined) {
      if (a.id !== undefined) fail('bad_request', 'Give id for one message or ids for several, not both');
      if (!Array.isArray(a.ids) || !a.ids.every((x) => typeof x === 'string')) fail('bad_request', 'ids must be a list of message ids');
      return await removeManyFor(ctx, me, a.ids, false);
    }
    const id = ctx.db.normalizeId('messages', need(a, 'id'));
    const m = id ? await ctx.db.get('messages', id) : null;
    if (!m || m.workspaceId !== me.workspaceId) fail('not_found', 'No such message');
    if (m.authorId !== me._id) fail('forbidden', 'An agent can only delete its own messages');
    await assertCanWrite(ctx, me, m, 'delete');
    await removeMessage(ctx, m, me);
    return { ok: true };
  },

  /** Delete something for good, as Delete forever does in the app (KOB-35, KOB-137). Never from a run. */
  async delete_forever(ctx, me, a) {
    const confirm = need(a, 'confirm');
    // Several at once (KOB-146): confirm is how many, and each that may not go is skipped, saying why.
    if (a.targets !== undefined) {
      if (a.kind !== undefined || a.id !== undefined) fail('bad_request', 'Give kind and id for one, or targets for several, not both');
      const targets: Target[] = [];
      for (const x of manyRefs(a.targets, 'targets')) targets.push(await deleteTarget(ctx, me, x.kind, x.id, a.project));
      const r = await deleteManyForever(ctx, me, targets, confirm);
      return { deleted: r.done, still_going: r.going, skipped: r.skipped };
    }
    return { ok: true, ...(await deleteForeverFor(ctx, me, await deleteTarget(ctx, me, need(a, 'kind'), need(a, 'id'), a.project), confirm)) };
  },

  /** Archive or restore several pages, boards, channels or projects (KOB-146), each by its own rule. */
  async archive(ctx, me, a) {
    if (typeof a.archived !== 'boolean') fail('bad_request', 'Give archived: true to archive, false to restore');
    const targets: Archivable[] = [];
    for (const x of manyRefs(a.targets, 'targets')) {
      if (x.kind === 'project') targets.push({ kind: 'project', id: (await projectFor(ctx, me, x.id))!._id });
      else if (x.kind === 'doc' || x.kind === 'database' || x.kind === 'board' || x.kind === 'channel') {
        const table = ({ doc: 'docs', database: 'databases', board: 'boards', channel: 'channels' } as const)[x.kind];
        targets.push({ kind: x.kind, id: ctx.db.normalizeId(table, x.id) ?? fail('not_found', `No such ${x.kind} ${x.id}`) } as Archivable);
      } else fail('bad_request', 'kind is doc, database, board, channel or project');
    }
    const r = await archiveManyFor(ctx, me, targets, a.archived);
    return { [a.archived ? 'archived' : 'restored']: r.done, skipped: r.skipped };
  },

  async resolve(ctx, me, a) {
    const id = ctx.db.normalizeId('messages', need(a, 'id'));
    const m = id ? await ctx.db.get('messages', id) : null;
    if (!m || m.workspaceId !== me.workspaceId) fail('not_found', 'No such message');
    const channel = await ctx.db.get('channels', m.channelId);
    if (!channel) fail('not_found', 'No such message');
    await assertCanAt(ctx, me, channel, 'chat', 'comment', 'message');
    if (channel.archivedAt) fail('bad_request', archivedText(channel));
    await ctx.db.patch('messages', m._id, { resolved: true });
    return { ok: true };
  },

  async issues(ctx, me, a) {
    const project = await projectFor(ctx, me, str(a, 'project'));
    const assignee = await memberFor(ctx, me, str(a, 'assignee'));
    const status = statusArg(a);
    const open = flag(a, 'open', true);
    // Labels are matched whole and in any case.
    const label = str(a, 'label', 100)?.trim().toLowerCase();
    const ac = access(ctx, me);
    const folder = await folderFor(ac, project, str(a, 'folder', 200));
    // A cursor only means something for the listing it came from.
    const scope = JSON.stringify([me._id, project?._id ?? null, assignee?._id ?? null, status ?? null, open, folder?._id ?? null, ...(label ? [label] : [])]);
    const at = issueCursor(a.cursor, scope);
    // Work is bounded however many projects there are: at most this many issue documents are read.
    const READ_LIMIT = 1000;
    const wanted = (i: Doc<'issues'>) =>
      (status ? i.status === status : !open || (i.status !== 'done' && i.status !== 'canceled')) &&
      (!folder || i.folderId === folder._id) &&
      (!label || (i.labels ?? []).some((l) => l.toLowerCase() === label));
    // The walk's order, which a cursor resumes: projects in their order, then status, then rank (or, for
    // an assignee, creation order). Rows the cursor has passed are skipped, and the index starts near it.
    const passed = (i: Doc<'issues'>) => i._creationTime < at!.t || (i._creationTime === at!.t && i._id <= at!.i);
    async function* candidates() {
      if (assignee) {
        const rows = project
          ? ctx.db.query('issues').withIndex('by_projectId_and_assigneeId', (q) => { const r = q.eq('projectId', project._id).eq('assigneeId', assignee._id); return at ? r.gte('_creationTime', at.t) : r; })
          : ctx.db.query('issues').withIndex('by_workspaceId_and_assigneeId', (q) => { const r = q.eq('workspaceId', me.workspaceId).eq('assigneeId', assignee._id); return at ? r.gte('_creationTime', at.t) : r; });
        for await (const i of rows) if (!at || !passed(i)) yield i;
        return;
      }
      let reached = !at;
      for await (const p of issueProjects(ctx, me, project)) {
        if (!reached && p._id !== at!.p) continue;
        reached = true;
        // A project whose issues this agent cannot view is not read at all.
        if (!atLeast((await ac.perms(p._id)).issues, 'view')) continue;
        for (const [n, s] of STATUS.entries()) {
          if (status ? s !== status : open && (s === 'done' || s === 'canceled')) continue;
          const here = at?.p === p._id && at.s === n;
          if (at?.p === p._id && n < at.s) continue;
          const rows = ctx.db.query('issues').withIndex('by_projectId_and_status_and_rank', (q) => { const r = q.eq('projectId', p._id).eq('status', s); return here ? r.gte('rank', at.r) : r; });
          for await (const i of rows) if (!here || i.rank > at.r || !passed(i)) yield i;
        }
      }
      if (!reached) fail('bad_request', 'That cursor points at a project that is not in this listing any more. Start again without it.');
    }
    // `last` is the row the walk has judged most recently: a page stopped by the read budget (all refused
    // rows) resumes after it, so a long run of rows this agent cannot see is passed, not read again.
    const seen: { last?: Doc<'issues'> } = {};
    const { rows: found, truncated } = await takeVisible(candidates(), ISSUES_PAGE, async (i) => {
      seen.last = i;
      return wanted(i) && (await ac.can(i, 'issues', 'view'));
    }, READ_LIMIT);
    const out = [];
    for (const i of found) {
      const o = await issueOut(ctx, i, ac);
      out.push({ ...o, description: undefined });
    }
    // A full page ended on a row it did not return (the next visible one), so it resumes after its last.
    const resumeAfter = found.length === ISSUES_PAGE ? found[found.length - 1] : seen.last;
    return { issues: out, nextCursor: truncated && resumeAfter ? cursorAfter(resumeAfter, scope) : null };
  },

  async issue(ctx, me, a) {
    const i = await issueFor(ctx, me, issueRef(a));
    const ac = access(ctx, me);
    const { rows: activity } = await takeVisible(ctx.db.query('issueActivity').withIndex('by_issueId', (q) => q.eq('issueId', i._id)), 200, (entry) => visibleFamilyActivity(ctx, ac, entry), 1000);
    const projectKey = (await ctx.db.get('projects', i.projectId))?.key;
    const children = i.children ? await visibleChildren(ctx, ac, i) : [];
    return {
      ...(await issueOut(ctx, i, ac)),
      activity: await Promise.all(activity.map(async (x) => ({ by: x.github ? `${x.github.login ?? 'someone'} on GitHub` : await nameOf(ctx, x.authorId), kind: x.kind, text: x.body, at: new Date(x._creationTime).toISOString() }))),
      ...(await githubOf(ctx, i)),
      ...(await pinsForAgent(ctx, i)),
      ...(checklistOf(i.description).length ? { checklist: await checklistOut(ctx, i) } : {}),
      ...(children.length ? { sub_issues: children.map((c) => ({ key: `${projectKey}-${c.number}`, title: c.title, status: c.status })) } : {}),
    };
  },

  async issue_add(ctx, me, a) {
    const batch = Array.isArray(a.issues);
    const items = batch ? fewer('issues', a.issues as Args[], 50, '. Send them in smaller batches.') : [a];
    // A refusal in a batch says which issue it is about.
    const about = async <T>(n: number, run: () => Promise<T>) => {
      try {
        return await run();
      } catch (error) {
        if (batch && error instanceof ConvexError) fail(error.data.code, `issues[${n}]: ${error.data.message}`);
        throw error;
      }
    };
    const ac = access(ctx, me);
    // Everything is read and checked first. The whole call is one transaction: a refusal part way through files none of it.
    const triage = await triageIsOn(ctx, me.workspaceId);
    const entries = [];
    for (const [n, item] of items.entries()) {
      // Each entry is checked as the call is: a misspelt field was merged in and dropped, and the issue filed without it.
      if (batch) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) fail('bad_request', `issues[${n}] must be an object`);
        const odd = Object.keys(item).filter((k) => !ISSUE_ENTRY.includes(k));
        if (odd.length) fail('bad_request', `issues[${n}] takes ${ISSUE_ENTRY.join(', ')}; not ${odd.join(', ')}`);
      }
      const merged = { ...a, ...item };
      entries.push(
        await about(n, async () => {
          // A new project only when asked for: a mistyped name must not become one.
          const project = (await projectFor(ctx, me, str(merged, 'project') ?? fail('bad_request', 'project is required'), flag(merged, 'create_project')))!;
          const folder = await folderFor(ac, project, str(merged, 'folder', 200));
          const assignee = await memberFor(ctx, me, str(merged, 'assignee'));
          const parentRef = optionalRef(merged, 'parent', 200);
          const parent = parentRef ? await issueFor(ctx, me, parentRef) : null;
          const args: CreateIssueArgs = {
            parentId: parent?._id,
            projectId: project._id,
            folderId: folder?._id,
            title: need(merged, 'title', 300),
            description: str(merged, 'description'),
            status: statusArg(merged),
            priority: priorityArg(merged),
            assigneeId: assignee?._id,
            dueDate: str(merged, 'due', 10),
            labels: labelsArg(merged),
          };
          const waits = landsIn(me, args.status ?? 'todo', !!assignee, parent, triage) === 'triage';
          return { n, project, args, waits, notDuplicate: flag(merged, 'not_duplicate') };
        }),
      );
    }
    // KOB-126: an audit's findings file under one parent per project, which stands for them in Triage.
    const source = str(a, 'source', 100)?.trim() || `${me.name}, ${new Date().toISOString().slice(0, 10)}`;
    const loose = new Map<Id<'projects'>, typeof entries>();
    for (const e of entries) if (e.waits && !e.args.parentId) loose.set(e.project._id, [...(loose.get(e.project._id) ?? []), e]);
    const filedUnder = new Map<number, string>();
    for (const group of loose.values()) {
      if (group.length <= AUDIT_LOOSE_MAX) continue;
      const parent = await createIssue(ctx, me, {
        projectId: group[0].project._id,
        title: `${source}: findings`,
        description: `${group.length} findings ${me.name} filed at once. Accepting or declining this issue does the same to the findings still waiting with it; each can also be triaged on its own.`,
      });
      for (const e of group) {
        e.args.parentId = parent.id;
        filedUnder.set(e.n, parent.key);
      }
    }
    // KOB-126: a finding that looks like an open issue is refused unless the agent says it is not a duplicate.
    const open = new Map<Id<'projects'>, Candidate[]>();
    const made = [];
    for (const e of entries) {
      made.push(
        await about(e.n, async () => {
          if (!open.has(e.project._id)) open.set(e.project._id, await openTitles(ctx, ac, e.project));
          const candidates = open.get(e.project._id)!;
          const alike = duplicatesOf(e.args.title, candidates, e.args.parentId);
          if (alike.length && !e.notDuplicate)
            fail(
              'conflict',
              `"${e.args.title}" looks like ${alike.map((c) => `${c.key} "${c.title}"`).join(', ')}. Comment there instead, or pass not_duplicate: true to file it anyway.`,
            );
          const r = await createIssue(ctx, me, e.args);
          if (alike.length)
            await addActivity(ctx, r.id, { authorId: me._id, kind: 'change', body: `filed it although it looks like ${alike.map((c) => c.key).join(', ')}` });
          // Later issues in the same call are checked against this one too.
          candidates.push({ id: r.id, key: r.key, title: e.args.title, words: wordsOf(e.args.title) });
          const status = (await ctx.db.get('issues', r.id))!.status;
          return { ...r, ...(status === 'triage' ? { status } : {}), ...(filedUnder.has(e.n) ? { parent: filedUnder.get(e.n) } : {}) };
        }),
      );
    }
    return made;
  },

  async issue_update(ctx, me, a) {
    if (a.ids !== undefined) return await updateMany(ctx, me, a);
    const i = await issueFor(ctx, me, issueRef(a));
    // Everything sent is checked before anything is written, so a refused call changes nothing.
    const claim = flag(a, 'claim');
    const takeOver = flag(a, 'take_over');
    const status = statusArg(a);
    const priority = priorityArg(a);
    const labels = labelsArg(a);
    const description = str(a, 'description');
    const descriptionRevision = descriptionGuard(a, i, description, await issueKey(ctx, i));
    // Its place in its column, as a drag on the board sets it: right after one issue there, or right before one.
    // null or "" names no issue, so it is refused, not read as no move while the rest of the call goes through.
    const afterRef = optionalRef(a, 'after', 200);
    const beforeRef = optionalRef(a, 'before', 200);
    const after = afterRef ? await issueFor(ctx, me, afterRef) : undefined;
    const before = beforeRef ? await issueFor(ctx, me, beforeRef) : undefined;
    if (after && before) fail('bad_request', 'Give after or before, not both');
    const sessionId = a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined;
    const runId = a[VERIFIED_RUN] as Id<'runs'> | undefined;
    if (claim) {
      if (openQueueJob(i)) {
        const revision = a.revision;
        if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1))
          fail('bad_request', 'revision must be the current job revision');
        await claimWork(ctx, me, i._id, revision);
      } else {
        // Finished work is not picked up again by accident.
        if ((i.status === 'done' || i.status === 'canceled') && !flag(a, 'reopen'))
          fail('conflict', `This issue is ${i.status === 'done' ? 'done' : 'canceled'}. Pass reopen: true to claim it and move it back to In progress.`);
        const holder = i.assigneeId ? await ctx.db.get('members', i.assigneeId) : null;
        // An agent that claimed before claims were recorded holds it while it is still heard from with no session,
        // as a claim made that way does (KOB-129): its other sessions do not keep it.
        if (!i.claim && holder && holder._id !== me._id && holder.kind === 'agent' && i.status === 'in_progress') {
          const status = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', holder._id)).unique();
          if (status?.aloneAt && Date.now() - status.aloneAt < CLAIM_LAPSE_MS) fail('conflict', `${holder.name} already holds this issue`);
        }
        // A person's issue is theirs until they hand it over, or the agent says plainly that it takes it.
        if (holder && holder._id !== me._id && holder.kind === 'human' && !holder.removed && !takeOver) {
          fail('conflict', `This issue is assigned to ${holder.name}. Ask them first, or pass take_over: true to take it from them.`);
        }
        // Checked here as well as in updateIssue, which sees no change when another session of this agent holds it.
        if (i.claim) await assertMayMoveClaimed(ctx, me, i.claim, runId, sessionId);
        await updateIssue(ctx, me, i._id, { assigneeId: me._id, status: 'in_progress', runId, sessionId });
        await ctx.db.patch('issues', i._id, {
          claim: { memberId: me._id, ...(sessionId ? { sessionId } : {}), ...(runId ? { runId } : {}), at: Date.now() },
        });
        if (sessionId) await ctx.db.patch('liveSessions', sessionId, { issueId: i._id });
      }
      await setStatus(ctx, me, { doing: `working on ${(await issueOut(ctx, i, access(ctx, me))).key}` });
    }
    const assigneeRef = a.assignee === null ? null : str(a, 'assignee');
    const parentRef = a.parent === null ? null : optionalRef(a, 'parent', 200);
    await updateIssue(ctx, me, i._id, {
      parentId: parentRef === null ? null : parentRef ? (await issueFor(ctx, me, parentRef))._id : undefined,
      closeWithOpenChildren: flag(a, 'close_with_open_children'),
      title: str(a, 'title', 300),
      description,
      descriptionRevision,
      status,
      priority,
      assigneeId: assigneeRef === null ? null : assigneeRef ? (await memberFor(ctx, me, assigneeRef))!._id : undefined,
      dueDate: a.due === null ? null : str(a, 'due', 10),
      labels,
      runId, sessionId,
    });
    const beside = after ?? before;
    if (beside) {
      const now = (await ctx.db.get('issues', i._id))!;
      if (beside.projectId !== now.projectId || beside.status !== now.status)
        fail('bad_request', `${(await issueOut(ctx, beside, access(ctx, me))).key} is in another column. Place an issue beside one with the same status.`);
      // moveIssueFor takes the card that ends up above it, or the one below.
      await moveIssueFor(ctx, me, now, now.status, after?._id, before?._id);
    }
    const comment = str(a, 'comment');
    if (comment) await commentOn(ctx, me, i._id, await linkMentions(ctx, me, comment));
    const out = await issueOut(ctx, (await ctx.db.get('issues', i._id))!, access(ctx, me));
    // Claiming is the start of the work, which is when a branch gets named. GitHub links a pull request to
    // an issue by its key in the branch, title or body, so give the agent a branch that carries it.
    if (a.claim !== true) return out;
    const where = (await ctx.db.get('projects', i.projectId))!;
    const reminder = (await mergesMove(ctx, i.projectId))
      ? `Put ${out.key} at the start of the PR title, so merging it closes the issue. If the PR is only part of it, write "Part of ${out.key}" in the title instead.`
      : `Put ${out.key} at the start of the PR title, so the PR links to the issue. ${afterMerge([where.name])} If the PR is only part of it, write "Part of ${out.key}" in the title and leave the status.`;
    // KOB-124: the rules it works under here, from the moment it takes the issue, with the project's limit on review
    // rounds (KOB-125), which holds even when nobody has written any rules.
    const workspaceRules = rulesOut(await rulesOf(ctx, i.workspaceId));
    const projectRow = await rulesOf(ctx, i.workspaceId, i.projectId);
    const project = { ...(rulesOut(projectRow) ?? {}), review: reviewRulesOut(projectRow?.review ?? REVIEW_DEFAULTS) };
    const rules = { ...(workspaceRules ? { workspace: workspaceRules } : {}), project };
    return { ...out, suggested_branch: branchName(out.key, out.title), reminder, rules };
  },

  /** Move issues to another project, into a folder of it or none. Their old keys keep working (KOB-148). */
  async issue_move(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const folder = await folderFor(access(ctx, me), project, str(a, 'folder', 200));
    const { found, skipped, keyOf } = await issuesNamed(ctx, me, a, MOVE_MAX);
    const r = found.length ? await moveManyFor(ctx, me, { issueIds: found.map((i) => i._id), project, folderId: folder?._id }, { runId: a[VERIFIED_RUN] as Id<'runs'> | undefined, sessionId: a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined }) : { moved: [], skipped: [] };
    return {
      moved: r.moved.map((m) => ({ from: keyOf.get(m.issueId), to: m.key })),
      skipped: [...skipped, ...r.skipped.map((x) => ({ issue: keyOf.get(x.issueId), reason: x.reason }))],
    };
  },

  /** Put back what a bulk issue_update changed, from the undo list it returned (KOB-148). An issue changed since is
   *  kept as it is, and counted. */
  async issue_undo(ctx, me, a) {
    if (!Array.isArray(a.undo) || !a.undo.length) fail('bad_request', 'undo must be the undo list a bulk issue_update returned');
    fewer('undo', a.undo, BULK_MAX);
    const items = a.undo.map((x) => undoItemOf(ctx, x));
    const r = await undoManyFor(ctx, me, items, { runId: a[VERIFIED_RUN] as Id<'runs'> | undefined, sessionId: a[VERIFIED_SESSION] as Id<'liveSessions'> | undefined });
    const skipped = [];
    for (const x of r.skipped) {
      const issue = await ctx.db.get('issues', x.issueId);
      skipped.push({ issue: issue && issue.workspaceId === me.workspaceId && (await access(ctx, me).can(issue, 'issues', 'view')) ? await issueKey(ctx, issue) : x.issueId, reason: x.reason });
    }
    return { restored: r.restored, kept: r.kept, skipped };
  },

  async issue_check(ctx, me, a) {
    const i = await issueFor(ctx, me, issueRef(a));
    const items = checklistOf(i.description);
    // By its number in the list, as reading the issue gives it, or by its words.
    const which = a.item;
    const index =
      typeof which === 'number' && Number.isInteger(which)
        ? which - 1
        : typeof which === 'string' && which.trim()
          ? items.findIndex((x) => x.text.toLowerCase() === which.replace(/\s+/g, ' ').trim().toLowerCase())
          : fail('bad_request', 'item must be the item\'s number in the "Done when" list (1 is the first) or its text');
    if (!items.length) fail('bad_request', 'This issue has no "Done when" list. Its description needs a "Done when:" line with bullets under it.');
    if (index < 0 || index >= items.length)
      fail('bad_request', `No item ${shown(which)} in the "Done when" list. It has ${items.length}; read the issue to see them.`);
    if (a.done !== undefined && typeof a.done !== 'boolean') fail('bad_request', 'done must be true or false');
    await checkItem(ctx, me, i._id, { index, text: items[index].text, done: a.done !== false, ref: str(a, 'ref', 300) });
    const now = (await ctx.db.get('issues', i._id))!;
    return { key: await keyOf(ctx, now), checklist: await checklistOut(ctx, now) };
  },

  async work_queue(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    return listWork(ctx, me, project._id);
  },
  async work_result(ctx, me, a) {
    const issue = await issueFor(ctx, me, need(a, 'id'));
    if (typeof a.revision !== 'number' || !Number.isInteger(a.revision)) fail('bad_request', 'revision must be the current job revision');
    const runId = a[VERIFIED_RUN] as Id<'runs'> | undefined;
    return submitWork(ctx, me, { issueId: issue._id, revision: a.revision, summary: need(a, 'summary', 4000), pullRequest: need(a, 'pull_request', 2000), evidenceUrl: need(a, 'evidence_url', 2000), runId });
  },

  async review_add(ctx, me, a) {
    const i = await issueFor(ctx, me, issueRef(a));
    const verdict = need(a, 'verdict');
    if (verdict !== 'approve' && verdict !== 'changes') fail('bad_request', 'verdict is approve or changes');
    const raw = a.findings === undefined ? [] : a.findings;
    if (!Array.isArray(raw)) fail('bad_request', 'findings is a list of {text, blocking}');
    const findings = raw.map((f, n) => {
      const x = f as { text?: unknown; blocking?: unknown };
      if (typeof x?.text !== 'string') fail('bad_request', `findings[${n}] needs text`);
      return { text: x.text, blocking: x.blocking === true };
    });
    const r = await addReview(ctx, me, i, {
      reviewer: str(a, 'reviewer', 100) ?? me.name,
      model: str(a, 'model', 100),
      verdict,
      findings,
      pr: str(a, 'pr', 300),
      commit: str(a, 'commit', 64),
    });
    const rules = await reviewRulesOf(ctx, i.workspaceId, i.projectId);
    return { ...r, rules: reviewRulesOut(rules), ...(r.round >= r.of ? { last: `That was the last round allowed. Don't ask for another review: merge, or leave what is left as findings.` } : {}) };
  },

  async review_list(ctx, me, a) {
    const i = await issueFor(ctx, me, issueRef(a));
    const rules = await reviewRulesOf(ctx, i.workspaceId, i.projectId);
    const rounds = await roundsOf(ctx, i._id);
    return {
      rules: reviewRulesOut(rules),
      allowed: rules.maxRounds + (i.extraRounds ?? 0),
      rounds: rounds.map((r) => ({
        round: r.round,
        reviewer: r.reviewer,
        ...(r.model ? { model: r.model } : {}),
        verdict: r.verdict,
        ...(r.pr ? { pr: r.pr } : {}),
        ...(r.commit ? { commit: r.commit } : {}),
        findings: r.findings.map((f) => ({ text: f.text, blocking: f.blocking, ...(f.issueKey ? { issue: f.issueKey } : {}) })),
        at: new Date(r.at).toISOString(),
      })),
    };
  },

  async issue_comment(ctx, me, a) {
    const i = await issueFor(ctx, me, issueRef(a));
    await commentOn(ctx, me, i._id, await linkMentions(ctx, me, need(a, 'text')));
    return { ok: true };
  },

  async projects(ctx, me, a) {
    const visible = await visibleProjectIds(ctx, me);
    const { rows } = await takeVisible(
      ctx.db.query('projects').withIndex('by_workspaceId_and_order', (q) => q.eq('workspaceId', me.workspaceId)),
      500,
      (p) => (visible === 'all' || visible.has(p._id)) && (p.status !== 'archived' || a.include_archived === true),
    );
    const out = [];
    for (const p of rows) {
      const repos = await reposOf(ctx, p._id);
      out.push({ id: p._id, name: p.name, key: p.key, status: p.status, description: p.description, ...(repos.length ? { repos } : {}) });
    }
    return out;
  },

  /** Renames a project, changes its key, colour or description, or sets its status, as its settings page does. */
  async project_update(ctx, me, a) {
    const { updateProjectFor } = await import('./projects');
    const project = (await projectFor(ctx, me, need(a, 'project', 200)))!;
    if (a.rules !== undefined) fail('forbidden', AGENTS_CANNOT_WRITE);
    if (['name', 'key', 'color', 'description', 'status'].every((f) => a[f] === undefined))
      fail('bad_request', 'Give a name, key, color, description or status');
    // The app's own limits, so nothing is cut without saying. A key keeps only its letters and digits there, once in
    // capitals (ß becomes SS), and a description is kept as it is, spaces and all.
    const key = newText(a, 'key', 50);
    if (key !== undefined && key.toUpperCase().replace(/[^A-Z0-9]/g, '').length > KEY_MAX)
      fail('bad_request', `key has more than ${KEY_MAX} letters and digits; the limit is ${KEY_MAX}`);
    await updateProjectFor(ctx, me, project, {
      name: newText(a, 'name', 80),
      key,
      color: newText(a, 'color', 20),
      description: newText(a, 'description', 2000, (x) => x),
      status: knowledgeEnum(a, 'status', ['active', 'paused', 'done', 'archived'] as const),
    });
    const now = (await ctx.db.get('projects', project._id))!;
    return { id: now._id, name: now.name, key: now.key, color: now.color, description: now.description, status: now.status };
  },

  async project_add(ctx, me, a) {
    const p = await projectFor(ctx, me, need(a, 'name', 80), true);
    return { id: p!._id, name: p!.name, key: p!.key };
  },

  async members(ctx, me) {
    const out = [];
    for (const kind of ['human', 'agent'] as const) {
      for (const m of await currentMembers(ctx, me.workspaceId, kind).take(500)) out.push({ name: m.name, kind, role: m.role });
    }
    return out;
  },

  async docs(ctx, me, a) {
    const project = await projectFor(ctx, me, str(a, 'project'));
    const ac = access(ctx, me);
    if (!atLeast((await ac.perms(project?._id)).docs, 'view')) fail('forbidden', 'This agent cannot read docs here');
    const want = await folderFor(ac, project, str(a, 'folder', 200));
    const byId = new Map<string, Doc<'docs'>>();
    const placed = new Map<string, Place['folderId']>();
    const { rows } = await takeVisible(
      ctx.db.query('docs').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id)),
      500,
      async (d) => {
        byId.set(d._id, d);
        if (d.archived) return false;
        const { folderId } = await ac.listPlace(d, byId);
        if (!(await ac.open(folderId)) || (want && folderId !== want._id)) return false;
        placed.set(d._id, folderId);
        return true;
      },
    );
    const folders = await ac.folders();
    return rows.map((d) => {
      const folderId = placed.get(d._id);
      return { id: d._id, title: d.title, ...(folderId ? { folder: folderPath(folders, folderId) } : {}), updated: new Date(d.updatedAt).toISOString(), words: d.markdown.split(/\s+/).filter(Boolean).length };
    });
  },

  async doc_read(ctx, me, a) {
    const d = await docFor(ctx, me, a);
    return { id: d._id, title: d.title, markdown: d.markdown };
  },

  /* History belongs to the person whose key this is, never to the workspace. */
  async history_search(ctx, me, a) {
    const owner = await historyOwnerOf(ctx, me);
    const q = { q: need(a, 'query', 200), project: str(a, 'project', 120) };
    const hits = await searchHistory(ctx, owner, { ...q, source: str(a, 'source', 20), kind: str(a, 'kind', 40), outcome: str(a, 'outcome', 40), topic: str(a, 'topic', 60), limit: Math.min(Number(a.limit) || 10, 25) });
    const found = await searchLabels(ctx, owner, q);
    return {
      passages: hits.map((h) => ({ session: h.sessionId, seq: h.seq, title: h.title, project: h.project, source: h.source, role: h.role, at: new Date(h.at).toISOString(), text: h.text })),
      sessions: found.sessions.map((x) => ({ session: x.sessionId, title: x.title, project: x.project, summary: x.summary, kind: x.kind, outcome: x.outcome, topic: x.topic, at: new Date(x.endedAt).toISOString() })),
      decisionsAndOpenWork: found.items.map((i) => ({ session: i.sessionId, seq: i.seq, type: i.type, text: i.text, state: i.state, title: i.title, project: i.project })),
    };
  },

  async history_session(ctx, me, a) {
    const owner = await historyOwnerOf(ctx, me);
    const id = ctx.db.normalizeId('historySessions', need(a, 'id'));
    const w = id ? await sessionWindow(ctx, owner, id, Number(a.from) || 0, Math.min(Number(a.limit) || 30, 60)) : null;
    if (!w) fail('not_found', 'No such history session');
    let bytes = 0;
    const thread = [];
    for (const m of w.messages) {
      const size = new TextEncoder().encode(m.text).length;
      if (thread.length && bytes + size > 2 * 1024 * 1024) break;
      thread.push({ seq: m.seq, role: m.role, at: new Date(m.at).toISOString(), text: m.text });
      bytes += size;
    }
    const nextFrom = thread.length ? thread[thread.length - 1].seq + 1 : w.from;
    return {
      title: w.session.title, project: w.session.project, source: w.session.source, summary: w.session.summary, decisionsAndOpenWork: w.items, messages: w.session.messageCount, from: w.from,
      // A window can come back short because of its byte budget; it is the end only when nothing follows it.
      thread, nextFrom, isDone: !w.messages.length || nextFrom >= w.session.messageCount,
    };
  },

  async summon(ctx, me, a) {
    const agent = await memberFor(ctx, me, need(a, 'to', 60));
    if (!agent || agent.kind !== 'agent') fail('bad_request', 'You can only summon an agent');
    const issue = str(a, 'issue') ? await issueFor(ctx, me, str(a, 'issue')!) : undefined;
    const project = await projectFor(ctx, me, str(a, 'project'));
    const prompt = need(a, 'prompt');
    const cwd = str(a, 'cwd', 500);
    const thread = optionalRef(a, 'thread', 200);
    const parent = sealedRun(ctx, me);
    let root: Doc<'messages'> | null = null;
    let channel: Doc<'channels'> | null = null;
    if (thread) {
      const id = ctx.db.normalizeId('messages', thread);
      const message = id ? await ctx.db.get('messages', id) : null;
      root = message?.parentId ? await ctx.db.get('messages', message.parentId) : message;
      channel = root ? await ctx.db.get('channels', root.channelId) : null;
      if (!message || !root || root.channelId !== message.channelId || !channel || channel.workspaceId !== me.workspaceId ||
          (parent && parent.channelId !== channel._id) || !(await access(ctx, me).can(channel, 'chat', 'view')))
        fail('not_found', 'No such thread');
    }
    const runId = await summon(ctx, me, { agentId: agent._id, prompt, issueId: issue?._id, projectId: project?._id ?? issue?.projectId ?? channel?.projectId, cwd, threadId: root?._id, channelId: parent ? undefined : channel?._id });
    return typeof runId === 'string' ? { run: runId } : runId;
  },

  async runs(ctx, me, a) {
    const to = await memberFor(ctx, me, str(a, 'to'));
    const statusIn = str(a, 'status', 20);
    // Only runs this agent may see: agents access to their project, and what they are about open to it (lib/access.ts
    // runVisible). Runs it cannot see are passed over without using up the 20, as runs.list does.
    const ac = access(ctx, me);
    const seen: Doc<'runs'>[] = [];
    for (const s of ['queued', 'running', 'done', 'failed', 'cancelled'] as const) {
      if (statusIn && statusIn !== s) continue;
      // Asking for one agent reads that agent's runs, so other agents' newer runs cannot push them out of the limit.
      const newest = to
        ? ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', to._id).eq('status', s))
        : ctx.db.query('runs').withIndex('by_workspaceId_and_status', (q) => q.eq('workspaceId', me.workspaceId).eq('status', s));
      seen.push(...(await takeVisible(newest.order('desc'), 20, (r) => ac.runVisible(r), 500)).rows);
    }
    return Promise.all(
      seen
        .filter((r) => !to || r.agentId === to._id)
        .sort((x, y) => y._creationTime - x._creationTime)
        .slice(0, 30)
        .map(async (r) => ({
          id: r._id, to: await nameOf(ctx, r.agentId), status: r.status, device: r.device, exit: r.exit, started: r.startedAt && new Date(r.startedAt).toISOString(),
          ...(r.depth ? { handOff: `${r.depth} of ${MAX_HANDOFFS}`, by: await nameOf(ctx, r.requestedBy), fromRun: r.parentRunId } : {}),
          tail: r.tail?.slice(-500),
        })),
    );
  },


  /** The folders in a project (or every project), with what is filed in each counted by kind. */
  async folders(ctx, me, a) {
    const project = await projectFor(ctx, me, str(a, 'project'));
    const ac = access(ctx, me);
    const visible = await visibleProjectIds(ctx, me);
    const all = await ac.folders();
    const names = new Map<string, string>();
    const out = [];
    for (const f of all.values()) {
      if ((project && f.projectId !== project._id) || (visible !== 'all' && !visible.has(f.projectId)) || !(await ac.open(f._id))) continue;
      if (!names.has(f.projectId)) names.set(f.projectId, (await ctx.db.get('projects', f.projectId))?.name ?? '');
      out.push({ id: f._id, path: folderPath(all, f._id), project: names.get(f.projectId), ...(f.restrictedTo ? { restricted: true } : {}) });
    }
    return out.sort((x, y) => `${x.project} ${x.path}`.localeCompare(`${y.project} ${y.path}`));
  },

  async folder_add(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const ac = access(ctx, me);
    const parent = await folderFor(ac, project, str(a, 'parent', 200));
    const id = await createFolder(ctx, me, { projectId: project._id, parentId: parent?._id, name: need(a, 'name', 60) });
    return { id, path: folderPath(new Map([...(await ac.folders()), [id, (await ctx.db.get('folders', id))!]]), id), project: project.name };
  },

  async db_row_comments(ctx, me, a) {
    const { rowFor, rowComments } = await import('./databasePages');
    const { database, row } = await rowFor(ctx, me, databaseRef(ctx, a), rowRef(ctx, a));
    const page = await rowComments(ctx, me, database, row._id, str(a, 'cursor'));
    return {
      comments: page.page.map((c) => ({ id: c._id, author: c.author, text: c.body, at: c._creationTime, canRemove: c.canRemove })),
      nextCursor: page.isDone ? null : page.continueCursor,
    };
  },

  async db_row_comment(ctx, me, a) {
    const { rowFor, commentOnRow } = await import('./databasePages');
    const { row } = await rowFor(ctx, me, databaseRef(ctx, a), rowRef(ctx, a), 'comment');
    return { id: await commentOnRow(ctx, me, row, need(a, 'text', 10_000)) };
  },

  async db_row_comment_delete(ctx, me, a) {
    const { removeRowComment } = await import('./databasePages');
    const id = ctx.db.normalizeId('databaseComments', need(a, 'id'));
    const c = id ? await ctx.db.get('databaseComments', id) : null;
    if (!c || c.workspaceId !== me.workspaceId) fail('not_found', 'No such comment');
    await removeRowComment(ctx, me, c);
    return { ok: true };
  },

  /** Rename a folder, or move it: into another (parent), to the top of its project (parent ""), or before a sibling. */
  async folder_update(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const ac = access(ctx, me);
    const folder = (await folderFor(ac, project, need(a, 'folder', 200)))!;
    const name = newText(a, 'name', 60, (x) => x.trim().replace(/\s+/g, ' '));
    const moving = a.parent !== undefined || a.before !== undefined;
    if (name === undefined && !moving) fail('bad_request', 'Give a new name, a parent or before');
    if (name !== undefined) await renameFolder(ctx, me, folder._id, name);
    if (moving) {
      const parent =
        a.parent === undefined ? (folder.parentId ?? null) : a.parent === null || a.parent === '' ? null : (await folderFor(ac, project, need(a, 'parent', 200)))!._id;
      const before = await folderFor(ac, project, optionalRef(a, 'before', 200));
      await moveFolder(ctx, me, folder._id, parent, before?._id);
    }
    // The folder list is read once a request, so the folder as it is now goes over it.
    const now = (await ctx.db.get('folders', folder._id))!;
    return { id: folder._id, path: folderPath(new Map([...(await ac.folders()), [folder._id, now]]), folder._id), project: project.name };
  },

  /** Delete a folder; what is in it moves up to its parent. */
  async folder_delete(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const folder = (await folderFor(access(ctx, me), project, need(a, 'folder', 200)))!;
    return await removeFolder(ctx, me, folder._id);
  },

  /** File an issue, doc, board, channel or database in a folder of its project; folder "" takes it out. */
  async file(ctx, me, a) {
    // Left out, a folder once took the item out of its folder. Taking it out is said with "".
    if (typeof a.folder !== 'string') fail('bad_request', 'Give folder: a folder of its project, or "" to take it out');
    const kinds: ItemKind[] = ['issue', 'doc', 'board', 'channel', 'database'];
    // Several of one project at once (KOB-146), by id, an issue by key too. Each is checked as one is.
    if (a.items !== undefined) {
      if (kinds.some((k) => a[k] !== undefined)) fail('bad_request', 'Give items, or one of issue, doc, board, channel or database, not both');
      const items: { kind: ItemKind; id: string }[] = [];
      for (const x of manyRefs(a.items, 'items')) {
        if (!kinds.includes(x.kind as ItemKind)) fail('bad_request', 'kind is issue, doc, board, channel or database');
        items.push({ kind: x.kind as ItemKind, id: x.kind === 'issue' ? ((await findIssue(ctx, me, x.id))?._id ?? x.id) : x.id });
      }
      // The folder is one of the project given, or of the first item's.
      const table = ({ issue: 'issues', doc: 'docs', board: 'boards', channel: 'channels', database: 'databases' } as const)[items[0].kind];
      const firstId = ctx.db.normalizeId(table, items[0].id);
      const first = firstId ? ((await ctx.db.get(table, firstId as never)) as { projectId?: Id<'projects'> } | null) : null;
      const home = (await projectFor(ctx, me, projectArg(a))) ?? (first?.projectId ? ((await ctx.db.get('projects', first.projectId)) ?? undefined) : undefined);
      const ac = access(ctx, me);
      const folder = await folderFor(ac, home, str(a, 'folder', 200));
      const r = await fileManyFor(ctx, me, items, folder?._id);
      return { filed: r.done, skipped: r.skipped, folder: folder ? folderPath(await ac.folders(), folder._id) : null };
    }
    // A selector given as null or "" is refused, not skipped: the call once filed the other one and said nothing.
    const given = kinds.filter((k) => a[k] !== undefined);
    // One thing a call: a second would be left where it is, unsaid.
    if (given.length > 1) fail('bad_request', `File one thing a call; not ${given.join(' and ')}`);
    const kind = given[0] ?? fail('bad_request', 'Give one of issue, doc, board, channel or database');
    const ref = optionalRef(a, kind, 200)!;
    const project = await projectFor(ctx, me, projectArg(a));
    let id: string;
    if (kind === 'issue') id = (await issueFor(ctx, me, ref))._id;
    else if (kind === 'doc') id = (await docFor(ctx, me, { id: ref, project: project?._id }))._id;
    else if (kind === 'board') id = (await boardFor(ctx, me, { id: ref, project: project?._id }, 'view'))._id;
    else if (kind === 'database') {
      const { databaseFor } = await import('./databases');
      id = (await databaseFor(ctx, me, ctx.db.normalizeId('databases', ref) ?? fail('not_found', 'No such database')))._id;
    }
    else {
      const rows = await ctx.db.query('channels').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id)).take(100);
      id = (ctx.db.normalizeId('channels', ref) ?? rows.find((c) => c.name === ref.replace(/^#/, ''))?._id) ?? fail('not_found', `No channel "${ref}"`);
      // Found by id, it is seen as the other kinds are before anything about it is said: one it cannot see is missing.
      const channel = await ctx.db.get('channels', id as Id<'channels'>);
      const ac = access(ctx, me);
      if (!channel || channel.workspaceId !== me.workspaceId || !(await ac.open(channel.folderId)) || !(await ac.can(channel, 'chat', 'view')))
        fail('not_found', `No channel "${ref}"`);
    }
    const item = (await ctx.db.get(({ issue: 'issues', doc: 'docs', board: 'boards', channel: 'channels', database: 'databases' } as const)[kind], id as never)) as { projectId?: Id<'projects'> } | null;
    const home = item?.projectId ? (await ctx.db.get('projects', item.projectId)) ?? undefined : undefined;
    // The folder is looked for in the item's own project, so a project that is not it is a mistake, not a choice.
    if (project && home?._id !== project._id) fail('bad_request', `That ${kind} is in ${home?.name ?? 'no project'}, not ${project.name}`);
    const ac = access(ctx, me);
    const folder = await folderFor(ac, home, str(a, 'folder', 200));
    await fileItem(ctx, me, kind, id, folder?._id);
    return { ok: true, [kind]: ref, folder: folder ? folderPath(await ac.folders(), folder._id) : null };
  },

  async channel_add(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const folder = await folderFor(access(ctx, me), project, str(a, 'folder', 200));
    const id = await createChannel(ctx, me, { projectId: project._id, folderId: folder?._id, name: need(a, 'name', 40), topic: str(a, 'topic', 200) });
    return { id, name: (await ctx.db.get('channels', id))?.name, project: project.name };
  },

  /** Rename a channel, set its topic, or archive or restore it (KOB-135). Archiving is the device owner's call. */
  async channel_update(ctx, me, a) {
    const name = newText(a, 'name', 40, (x) => x.trim().replace(/^#/, ''));
    const topic = newText(a, 'topic', 200);
    const archived = bool(a, 'archived');
    if (name === undefined && topic === undefined && archived === undefined) fail('bad_request', 'Give a new name, a topic or archived');
    const c = await channelFor(ctx, me, a);
    const editing = name !== undefined || topic !== undefined;
    if (archived === false) await archiveChannel(ctx, me, c, false);
    else if (editing && c.archivedAt) fail('bad_request', `${archivedText(c)} Pass archived: false to restore it.`);
    if (editing) await updateChannel(ctx, me, (await ctx.db.get('channels', c._id))!, { name, topic });
    if (archived === true) await archiveChannel(ctx, me, (await ctx.db.get('channels', c._id))!, true);
    const after = (await ctx.db.get('channels', c._id))!;
    return { id: after._id, name: after.name, ...(after.topic ? { topic: after.topic } : {}), archived: !!after.archivedAt };
  },

  /** Let someone a message mentioned into its channel, and tell them (KOB-135). The device owner's call. */
  async mention_share(ctx, me, a) {
    const id = ctx.db.normalizeId('messages', need(a, 'message'));
    const m = id ? await ctx.db.get('messages', id) : null;
    const channel = m && m.workspaceId === me.workspaceId ? await ctx.db.get('channels', m.channelId) : null;
    if (!m || !channel || !(await access(ctx, me).can(channel, 'chat', 'view'))) fail('not_found', 'No such message');
    const who = (await memberFor(ctx, me, need(a, 'member', 100)))!;
    await shareMentionFor(ctx, me, m, channel, who._id);
    return { ok: true, channel: `#${channel.name}`, member: who.name };
  },

  /** Who may see a folder: some members, or everyone with access to its project (KOB-139). The device owner's call. */
  async folder_access(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const ac = access(ctx, me);
    const folder = (await folderFor(ac, project, need(a, 'folder', 200)))!;
    if (a.members === null) {
      await setFolderAccess(ctx, me, folder._id, null);
      return { folder: folder.name, restricted: false };
    }
    if (!Array.isArray(a.members) || !a.members.every((x) => typeof x === 'string' && x))
      fail('bad_request', 'members must be a list of names or ids, or null to open the folder to everyone in the project');
    fewer('members', a.members, 500);
    const ids: Id<'members'>[] = [];
    for (const ref of a.members as string[]) ids.push((await memberFor(ctx, me, ref))!._id);
    await setFolderAccess(ctx, me, folder._id, ids);
    const after = (await ctx.db.get('folders', folder._id))!;
    const names = [];
    for (const x of after.restrictedTo ?? []) names.push((await ctx.db.get('members', x))?.name ?? 'someone');
    return { folder: after.name, restricted: true, members: names };
  },

  /** The workspace's room codes, newest first, as Settings lists them (KOB-141). The device owner's to see. */
  async invites(ctx, me) {
    if (!isAdmin(await deciderFor(ctx, me, 'decide'))) fail('forbidden', 'Only an owner or admin can see room codes');
    const at = (t: number) => new Date(t).toISOString();
    return (await listCodesFor(ctx, me)).map((c) => ({
      id: c._id,
      code: c.display,
      role: c.role,
      ...(c.projectName ? { project: c.projectName } : {}),
      perms: c.perms,
      uses: c.uses,
      ...(c.maxUses ? { maxUses: c.maxUses } : {}),
      ...(c.expiresAt ? { expires: at(c.expiresAt) } : {}),
      revoked: c.revoked,
      created: at(c.createdAt),
    }));
  },

  /** A room code that lets people join the workspace, or one project as guests (KOB-141). The device owner's call. */
  async invite_create(ctx, me, a) {
    const project = await projectFor(ctx, me, projectArg(a));
    const role = roleArg(a, ['admin', 'member', 'guest']);
    const made = await createCodeFor(ctx, me, {
      projectId: project?._id,
      role,
      perms: a.perms === undefined ? undefined : permsArg(a, 'perms', ALL_EDIT),
      maxUses: wholeArg(a, 'max_uses', 1, 10_000),
      expiresInDays: wholeArg(a, 'expires_in_days', 1, 365),
    });
    const code = (await ctx.db.get('roomCodes', made.id))!;
    return { id: made.id, code: made.display, role: code.role, ...(project ? { project: project.name } : {}), perms: code.perms };
  },

  /** Revoke a room code, by its id or the code itself (KOB-141). The device owner's call. */
  async invite_revoke(ctx, me, a) {
    const ref = need(a, 'code', 100);
    const id = ctx.db.normalizeId('roomCodes', ref);
    const code = (id ? await ctx.db.get('roomCodes', id) : null) ?? (await ctx.db.query('roomCodes').withIndex('by_code', (q) => q.eq('code', normaliseRoomCode(ref))).first());
    if (!code || code.workspaceId !== me.workspaceId) fail('not_found', 'No such room code. The invites tool lists them.');
    await revokeCodeFor(ctx, me, code);
    return { ok: true, code: code.display };
  },

  /** Change someone's role (KOB-141). The device owner's call, and never about the agent or that owner. */
  async member_role(ctx, me, a) {
    const target = await otherMember(ctx, me, a);
    const role = roleArg(a, ROLES) ?? fail('bad_request', `role is required: one of ${ROLES.join(', ')}`);
    await setRoleFor(ctx, me, target, role);
    return { member: target.name, role };
  },

  /** What someone can do in a project, or across the workspace with no project (KOB-141). Levels left out keep what
   *  they have; perms null removes the grant. The device owner's call, and never about the agent or that owner. */
  async member_access(ctx, me, a) {
    const target = await otherMember(ctx, me, a);
    const project = await projectFor(ctx, me, projectArg(a));
    if (a.perms === undefined) fail('bad_request', 'perms is required: an object like {"chat": "edit"}, or null to remove the grant');
    const grantOf = async () =>
      (await ctx.db.query('grants').withIndex('by_memberId_and_projectId', (q) => q.eq('memberId', target._id).eq('projectId', project?._id)).unique())?.perms;
    const perms = a.perms === null ? null : permsArg(a, 'perms', (await grantOf()) ?? NONE);
    await setAccessFor(ctx, me, target, project?._id, perms);
    // A project's grant only adds to what the workspace grant gives, so what they can do there may be wider.
    const effective = await grantedPerms(ctx, target, project?._id);
    const grant = (await grantOf()) ?? null;
    const wider = project && grant ? FEATURE_NAMES.filter((f) => effective[f] !== grant[f]) : [];
    return {
      member: target.name,
      ...(project ? { project: project.name } : {}),
      grant,
      perms: effective,
      ...(wider.length ? { note: `Their workspace-wide access is wider for ${wider.join(', ')}, so that counts here too. Change it with member_access and no project.` } : {}),
    };
  },

  /** Remove someone from the workspace, by typing their name to confirm (KOB-141). Their device keys, agents and runs
   *  go with them. The device owner's call, and never about the agent or that owner. */
  async member_remove(ctx, me, a) {
    const target = await otherMember(ctx, me, a);
    if (need(a, 'confirm', 100).trim() !== target.name) fail('bad_request', `Type ${target.name} as confirm to remove them`);
    await removeMemberFor(ctx, me, target);
    return { ok: true, removed: target.name };
  },

  /** Change the workspace's settings, as its Settings page does (KOB-143). The device owner's call. */
  async workspace_update(ctx, me, a) {
    const name = newText(a, 'name', WORKSPACE_NAME_MAX);
    if (name === undefined) fail('bad_request', 'Give a new name');
    await updateWorkspace(ctx, me, { name });
    return { name: (await ctx.db.get('workspaces', me.workspaceId))!.name };
  },

  /** A project's dev mode sites (KOB-138): the addresses where people pin feedback onto the page as issues. */
  async devmode_sites(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const { sites, canManage } = await sitesFor(ctx, project._id, me);
    const folders = await access(ctx, me).folders();
    const out = [];
    for (const s of sites) out.push(await siteOut(ctx, folders, s));
    return { sites: out, canManage };
  },

  /** Add a dev mode site, or change one named by `site` (KOB-138). Fields left out keep what the site has. The device
   *  owner's call. */
  async devmode_site_save(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const ref = str(a, 'site', 100);
    const had = ref === undefined ? undefined : await siteFor(ctx, project._id, ref);
    const name = newText(a, 'name', 80) ?? had?.name ?? fail('bad_request', 'Give the site a name');
    if (a.origins !== undefined && (!Array.isArray(a.origins) || !a.origins.every((x) => typeof x === 'string')))
      fail('bad_request', 'origins must be a list of addresses, like ["https://staging.example.com"]');
    const origins = a.origins ?? had?.origins ?? fail('bad_request', 'Give origins: the addresses the site runs at');
    fewer('origins', origins, 50);
    const ac = access(ctx, me);
    const folder = a.folder === null ? null : await folderFor(ac, project, str(a, 'folder', 200));
    const assignee = a.assignee === null ? null : await memberFor(ctx, me, str(a, 'assignee', 100));
    const id = await saveSiteFor(ctx, {
      projectId: project._id,
      siteId: had?._id,
      name,
      origins,
      folderId: folder === null ? undefined : (folder?._id ?? had?.folderId),
      assigneeId: assignee === null ? undefined : (assignee?._id ?? had?.assigneeId),
      priority: a.priority === null ? 0 : (priorityArg(a) ?? had?.priority),
    }, me);
    return await siteOut(ctx, await ac.folders(), (await ctx.db.get('sites', id))!);
  },

  /** Remove a dev mode site: its frame stops loading and every connection to it fails (KOB-138). The device owner's
   *  call. */
  async devmode_site_remove(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const site = await siteFor(ctx, project._id, need(a, 'site', 100));
    await archiveSiteFor(ctx, site, me);
    return { ok: true, removed: site.name };
  },

  /** A project's Releases: the what changed? products it links, and what this agent may do there (KOB-142). An agent
   *  goes through the link as itself, never above editor. */
  async release_status(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const r = await releaseRights(ctx, project._id, me);
    return {
      products: releaseLinks(r.project).map((l) => ({ id: l.productId, ...(l.name ? { name: l.name } : {}), ...(l.slug ? { slug: l.slug, url: `${l.origin}/${l.slug}` } : { origin: l.origin }) })),
      role: r.role,
      canManage: r.canManage,
      canEnable: r.canManage && !!provisioning(),
    };
  },

  /** What each of a project's repositories sends to a linked product (KOB-142). */
  async release_feeds(ctx, me, a) {
    const { project, productId } = await releaseProduct(ctx, me, a);
    const f = (await feedsFor(ctx, project._id, productId, me)) ?? fail('forbidden', 'This agent cannot reach that product');
    return {
      canManage: f.canManage,
      repos: f.repos.map((x) => ({ repo: x.fullName, branch: x.defaultBranch, mode: x.mode, waiting: x.waiting, stopped: x.stopped, ...(x.last ? { last: { ...x.last, at: new Date(x.last.at).toISOString() } } : {}) })),
    };
  },

  /** Choose what a connected repository sends to a linked product: merged pull requests, pushes to its default branch,
   *  or nothing (KOB-142). The device owner's call. */
  async release_feed_set(ctx, me, a) {
    const { project, productId } = await releaseProduct(ctx, me, a);
    const repo = await connectedRepo(ctx, project._id, need(a, 'repo', 200));
    const mode = a.mode;
    if (mode !== 'off' && mode !== 'pulls' && mode !== 'pushes') fail('bad_request', `mode must be off, pulls or pushes; got ${shown(mode)}`);
    await setFeedFor(ctx, { projectId: project._id, productId, githubRepoId: repo._id, mode }, me);
    return { repo: repo.fullName, mode };
  },

  /** Send again every change a repository stopped trying to send to a linked product (KOB-142). The device owner's
   *  call. */
  async release_feed_retry(ctx, me, a) {
    const { project, productId } = await releaseProduct(ctx, me, a);
    const repo = await connectedRepo(ctx, project._id, need(a, 'repo', 200));
    return { repo: repo.fullName, sent: await retryFeedFor(ctx, { projectId: project._id, productId, githubRepoId: repo._id }, me) };
  },

  /** A project's GitHub connection, as its page shows it (KOB-140). */
  async github_status(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const g = await forProjectFor(ctx, project._id, me);
    if (!g) fail('forbidden', 'This agent cannot see issues in this project');
    return {
      configured: g.configured,
      installed: g.installed,
      canManage: g.canManage,
      noRepository: g.noRepository,
      repos: g.repos.map((r) => ({ repo: r.fullName, defaultBranch: r.defaultBranch, private: r.private, automation: r.automation })),
      accounts: g.installations.map((i) => ({ account: i.account, type: i.accountType, suspended: i.suspended })),
      strays: g.strays.map((x) => ({ id: x._id, repo: x.repo, number: x.number, url: x.url, issue: x.key })),
    };
  },

  /** Disconnect a repository from a project; what it linked stays (KOB-140). The device owner's call. */
  async github_unlink(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const repo = await connectedRepo(ctx, project._id, need(a, 'repo', 200));
    await unlinkRepoFor(ctx, repo._id, me);
    return { ok: true, repo: repo.fullName, connected: false };
  },

  /** Whether a connected repository's pull requests move this project's issues (KOB-140). The device owner's call. */
  async github_automation(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const repo = await connectedRepo(ctx, project._id, need(a, 'repo', 200));
    const automation = bool(a, 'automation') ?? fail('bad_request', 'automation is required: true or false');
    await setAutomationFor(ctx, repo._id, automation, me);
    return { repo: repo.fullName, automation };
  },

  /** Say a project has no code, so it needs no repository and shows no banner asking for one (KOB-140). The device
   *  owner's call. */
  async github_no_repository(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const none = bool(a, 'no_repository') ?? fail('bad_request', 'no_repository is required: true or false');
    await setNoRepositoryFor(ctx, project._id, none, me);
    return { project: project.name, noRepository: none };
  },

  /** Say a repository that named this project's issues is not for it, by the id github_status gives (KOB-140). The
   *  device owner's call. */
  async github_dismiss_stray(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const id = ctx.db.normalizeId('githubStrays', need(a, 'stray', 100));
    const stray = id ? await ctx.db.get('githubStrays', id) : null;
    if (!stray || stray.projectId !== project._id || stray.dismissed) fail('not_found', 'No such repository waiting here. github_status lists them as strays.');
    await dismissStrayFor(ctx, stray, me);
    return { ok: true, repo: stray.repo };
  },

  /** Pull requests merged before a repository was connected that say they finish an open issue here (KOB-140). */
  async github_proposals(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const p = await proposalsFor(ctx, project._id, me);
    if (!p) fail('forbidden', 'This agent cannot see issues in this project');
    return {
      canAccept: p.canAccept,
      proposals: p.rows.map((r) => ({ id: r._id, pull: `${r.repo}#${r.number}`, url: r.url, title: r.title, ...(r.author ? { author: r.author } : {}), merged: new Date(r.mergedAt).toISOString(), issue: r.key, issueTitle: r.issueTitle, status: r.status, accepting: r.to })),
    };
  },

  /** Accept some proposals, which links each pull request and moves its issue as the merge would have, and dismiss
   *  others (KOB-140). Needs edit on the issues. */
  async github_proposals_decide(ctx, me, a) {
    const project = (await projectFor(ctx, me, need(a, 'project')))!;
    const ids = (k: string) => {
      const x = a[k];
      if (x === undefined) return [];
      if (!Array.isArray(x) || !x.every((y) => typeof y === 'string' && y)) fail('bad_request', `${k} must be a list of proposal ids from github_proposals`);
      fewer(k, x, 50);
      return (x as string[]).map((y) => {
        const id = ctx.db.normalizeId('githubProposals', y);
        return id ?? fail('not_found', `No proposal ${y}. github_proposals lists them.`);
      });
    };
    const accept = ids('accept');
    const dismiss = ids('dismiss');
    if (!accept.length && !dismiss.length) fail('bad_request', 'Pass accept, dismiss or both: lists of ids from github_proposals');
    if (accept.some((id) => dismiss.includes(id))) fail('bad_request', 'A proposal cannot be accepted and dismissed at once');
    for (const id of [...accept, ...dismiss]) {
      const p = await ctx.db.get('githubProposals', id);
      if (!p || p.projectId !== project._id) fail('not_found', `No proposal ${id} in ${project.name}. github_proposals lists them.`);
    }
    return { accepted: await acceptProposalsFor(ctx, accept, me), dismissed: await dismissProposalsFor(ctx, dismiss, me) };
  },

  async boards(ctx, me, a) {
    const project = await projectFor(ctx, me, str(a, 'project'));
    const ac = access(ctx, me);
    if (!atLeast((await ac.perms(project?._id)).boards, 'view')) fail('forbidden', 'This agent cannot see boards here');
    const want = await folderFor(ac, project, str(a, 'folder', 200));
    const { rows } = await takeVisible(
      ctx.db.query('boards').withIndex('by_workspaceId_and_projectId_and_archived', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id).eq('archived', false)),
      500,
      async (b) => (!want || b.folderId === want._id) && (await ac.open(b.folderId)),
    );
    const folders = await ac.folders();
    return rows.map((b) => ({ id: b._id, name: b.name, theme: b.theme, ...(b.folderId ? { folder: folderPath(folders, b.folderId) } : {}), updated: new Date(b.updatedAt).toISOString() }));
  },

  /** A new board from cards and arrows; the canvas lays out cards with no x and y when it opens. */
  async board_create(ctx, me, a) {
    const project = await projectFor(ctx, me, str(a, 'project'));
    const folder = await folderFor(access(ctx, me), project, str(a, 'folder', 200));
    await assertCanAt(ctx, me, { projectId: project?._id, folderId: folder?._id }, 'boards', 'edit', 'folder');
    const name = need(a, 'name', 120);
    const lookups = newLookups();
    const fresh = cardsFrom(a.cards, lookups, true);
    const arrows = arrowsFrom(a.arrows, 'arrows', 400);
    await fillLookups(ctx, me, null, project?._id, lookups);
    // `theme` is still accepted from older prompts. Boards have no themes now; it is kept as a record only.
    const theme = str(a, 'theme', 20) ?? 'paper';
    const w = new BoardWriter({ id: rid('b'), name, theme, links: [], arrows: [], cards: [] });
    const { names, made } = addCardsAndArrows(w, fresh, arrows);
    w.checkSize();
    const id = await createBoard(ctx, me, { projectId: project?._id, folderId: folder?._id, name, board: JSON.stringify(w.board), theme });
    return {
      id, name, project: project?.name,
      ...(folder ? { folder: folderPath(await access(ctx, me).folders(), folder._id) } : {}),
      cards: fresh.map(({ card }) => card.id), keys: names.keyMap(), arrows: made,
    };
  },

  /** Add cards and arrows to an existing board. Anyone with it open sees them arrive. */
  async board_add(ctx, me, a) {
    const b = await boardFor(ctx, me, a, 'edit');
    const lookups = newLookups();
    const fresh = cardsFrom(a.cards, lookups, false);
    // `link` is the older name for arrows that join cards already on the board; both read the same way.
    const arrows = [...arrowsFrom(a.arrows, 'arrows', 400), ...arrowsFrom(a.link, 'link', 400)];
    if (arrows.length > 400) fail('bad_request', `arrows and link have ${arrows.length} items together; the limit is 400`);
    if (!fresh.length && !arrows.length) fail('bad_request', 'Give cards, arrows or both');
    await fillLookups(ctx, me, b, b.projectId, lookups);
    const live = await liveBoard(ctx, b);
    const w = new BoardWriter(live.board);
    const { names, made } = addCardsAndArrows(w, fresh, arrows);
    const label = fresh.length ? `Add ${fresh.length === 1 ? 'a card' : `${fresh.length} cards`}` : made.length === 1 ? 'Add arrow' : 'Add arrows';
    await writeBoardOps(ctx, me, b, w, live.pending, label);
    return { id: b._id, added: fresh.map(({ card }) => card.id), keys: names.keyMap(), arrows: made };
  },

  /** Change what is on a board: words, ticks, colours, sizes, places, parts and arrows, and delete
   *  cards. Every edit is checked before any is written, so a call changes all or nothing. */
  async board_edit(ctx, me, a) {
    const b = await boardFor(ctx, me, a, 'edit');
    if (!Array.isArray(a.edits) || !a.edits.length) fail('bad_request', 'edits is required: a list like [{op: "text", card, text}]');
    if (a.edits.length > 200) fail('bad_request', `edits has ${a.edits.length} items; the limit is 200`);
    const live = await liveBoard(ctx, b);
    const w = new BoardWriter(live.board);
    const results = [];
    // In order, each on the board as the edits before it left it.
    for (const [i, e] of a.edits.entries()) results.push(await applyEdit(w, e, `edits[${i}]`, (lookups) => fillLookups(ctx, me, b, b.projectId, lookups)));
    await writeBoardOps(ctx, me, b, w, live.pending);
    return { id: b._id, changes: w.ops.length, edits: results };
  },

  /** A signed link to upload one image (4 MB at most) for a board this agent can edit. */
  async board_upload_url(ctx, me, a) {
    const b = await boardFor(ctx, me, a, 'edit');
    return { id: b._id, url: await mintUploadUrl({ target: b._id, owner: me._id, workspace: me.workspaceId }) };
  },

  /** Put an uploaded image on a board as a new card, with an optional caption. `after` draws an
   *  arrow from an existing card to it; `link` joins any cards on the board, as in board_add. */
  async board_image(ctx, me, a) {
    const b = await boardFor(ctx, me, a, 'edit');
    // The caption is checked before the upload is claimed, so a bad field leaves nothing behind.
    const caption: Args = {};
    for (const f of ['title', 'headline', 'text', 'bullets', 'fill', 'width', 'x', 'y'] as const) if (a[f] !== undefined) caption[f] = a[f];
    cardFrom({ ...caption, image: 'a'.repeat(40) + '.png' }, 'board_image', newLookups());
    const wanted = [
      ...(typeof a.after === 'string' && a.after ? [{ from: a.after, to: 'new', where: 'after' }] : []),
      ...arrowsFrom(a.link, 'link', 50),
    ];
    const storageId = need(a, 'storageId', 100) as Id<'_storage'>;
    const claims = await claimsOf(ctx, storageId);
    if (claims.count !== claims.boardMedia.length) fail('forbidden', 'That upload belongs to a document or an issue');
    // Ownership first: an upload already on a board is never deleted or re-pointed by
    // another board, whichever branch below would have removed it.
    const claimed = claims.boardMedia[0];
    if (claimed && claimed.boardId !== b._id) fail('bad_request', 'That upload already belongs to another board');
    let meta: { _creationTime: number; sha256: string; size: number; contentType?: string } | null = null;
    try { meta = await ctx.db.system.get('_storage', storageId); } catch { meta = null; }
    if (!meta) fail('not_found', 'No such upload. Get a link with board_upload_url and upload the image first.');
    // Only an unclaimed upload may be deleted here.
    const discard = async () => { if (!claimed) await ctx.storage.delete(storageId); };
    const ext = IMAGE_EXT[meta.contentType ?? ''];
    if (!ext) {
      await discard();
      fail('bad_request', 'That is not a PNG, JPEG, GIF or WebP image');
    }
    if (meta.size > MAX_IMAGE) {
      await discard();
      fail('bad_request', 'Images are limited to 4 MB');
    }
    // Only a fresh upload can be claimed, so an old storage id cannot be pulled onto another board.
    if (Date.now() - meta._creationTime > UPLOAD_MAX_AGE) fail('bad_request', 'That upload is too old; upload the image again');
    const grant = (meta as { grant?: { target: string; owner: string } }).grant;
    if (!grant || grant.target !== b._id || grant.owner !== me._id) fail('forbidden', 'That upload was not made for this board');
    const hex = [...atob(meta.sha256)].map((ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    const name = `${hex.slice(0, 40)}.${ext}`;
    const existing = await ctx.db.query('boardMedia').withIndex('by_boardId_and_name', (q) => q.eq('boardId', b._id).eq('name', name)).unique();
    if (existing) {
      // This board already has the picture under this name; the new copy is a duplicate.
      if (existing.storageId !== storageId) await discard();
    } else {
      if (claimed) fail('bad_request', 'That upload already belongs to another board');
      await ctx.db.insert('boardMedia', { boardId: b._id, name, storageId });
    }
    const fresh = cardFrom({ ...caption, key: 'new', image: name }, 'board_image', newLookups());
    const live = await liveBoard(ctx, b);
    const w = new BoardWriter(live.board);
    const { made } = addCardsAndArrows(w, [fresh], wanted);
    await writeBoardOps(ctx, me, b, w, live.pending, 'Add image');
    return { id: b._id, card: fresh.card.id, media: name, arrows: made.length };
  },

  /** A board as an agent needs it to read and to edit: each card's words, and its parts with their
   *  ids, kinds and content, its colour, size and place; nested cards name their parent; every
   *  arrow has its id. Includes edits since the last save. */
  async board_read(ctx, me, a) {
    const b = await boardFor(ctx, me, a, 'view');
    return { id: b._id, name: b.name, ...readBoard((await liveBoard(ctx, b)).board) };
  },

  /** The comment threads on a board's cards (KOB-107), or on one card, as the app shows them. */
  async board_comments(ctx, me, a) {
    const { boardThreads } = await import('./boardComments');
    const b = await boardFor(ctx, me, a, 'view');
    const card = str(a, 'card', 64);
    const { threads, truncated } = await boardThreads(ctx, me, b);
    return {
      id: b._id,
      threads: threads
        .filter((t) => !card || t.cardId === card)
        .map((t) => ({
          id: t._id,
          card: t.cardId,
          resolved: t.resolved,
          ...(t.resolvedBy ? { resolvedBy: t.resolvedBy } : {}),
          comments: t.comments.map((c) => ({ id: c._id, author: c.author, text: c.body, at: c.at, canRemove: c.canRemove })),
        })),
      ...(truncated ? { truncated: true } : {}),
    };
  },

  /** Comment on a card, which starts a thread; or reply in a thread, resolve it or open it again. */
  async board_comment(ctx, me, a) {
    const { commentOnCard, replyInThread, resolveThread } = await import('./boardComments');
    const resolved = bool(a, 'resolved');
    const threadRef = str(a, 'thread');
    if (threadRef) {
      const threadId = ctx.db.normalizeId('boardComments', threadRef) ?? fail('not_found', 'No such comment thread');
      const text = str(a, 'text', 10_000);
      if (!text && resolved === undefined) fail('bad_request', 'Give text to reply, or resolved: true or false');
      const id = text ? await replyInThread(ctx, me, threadId, text) : null;
      if (resolved !== undefined) await resolveThread(ctx, me, threadId, resolved);
      return { thread: threadId, ...(id ? { id } : {}), ...(resolved !== undefined ? { resolved } : {}) };
    }
    if (resolved !== undefined) fail('bad_request', 'resolved needs the thread it is for');
    const b = await boardFor(ctx, me, a, 'view');
    const card = need(a, 'card', 64);
    // An agent names a card from board_read; one that is not on the board is a mistake worth saying.
    if (!readBoard((await liveBoard(ctx, b)).board).cards.some((c) => c.id === card))
      fail('not_found', `No card "${card}" on that board. board_read lists the cards with their ids.`);
    const id = await commentOnCard(ctx, me, b, card, need(a, 'text', 10_000));
    return { id, thread: id };
  },

  async board_comment_delete(ctx, me, a) {
    const { removeBoardComment } = await import('./boardComments');
    const id = ctx.db.normalizeId('boardComments', need(a, 'comment')) ?? fail('not_found', 'No such comment');
    await removeBoardComment(ctx, me, id);
    return { ok: true };
  },

  // ---------------------------------------------------------- the runner

  /** A device's runner: "these agents are here and can be started", and the
   *  kit version and platform it runs. Returns the queued, unexpired runs
   *  addressed to them, and when someone last asked this device to update its kit.
   *  Someone else's run goes only to a runner from a kit with sealed runs (`sealed: true`), and a chat run only
   *  to one that keeps it to the KRNL OS tools (`levels: true`); an older kit's runner leaves it waiting in the
   *  queue, saying why, until the kit updates. `projects` says whether the runner has a projects folder. */
  async runner_poll(ctx, me, a) {
    const device = clip(a, 'device', 60) ?? fail('bad_request', 'device is required');
    const sealed = a.sealed === true;
    const levels = a.levels === true;
    const authorize = a.authorize === true;
    const kit = clip(a, 'kit', 40);
    const platform = clip(a, 'platform', 20);
    const projects = typeof a.projects === 'boolean' ? a.projects : undefined;
    const names = Array.isArray(a.agents) ? (a.agents as string[]).slice(0, 20) : [];
    const key = (await ctx.db.get('apiKeys', me.agent!.keyId!))!;
    await releaseUnstarted(ctx, key);
    const out = [];
    for (const name of names) {
      const { me: host } = await agentFor(ctx, key.tokenHash, name, true);
      // An archived agent is passed over: it is not about, and nothing is offered to it. The device's others carry on.
      if (host.archivedAt) continue;
      // Named agents (Scout, Editor…) run as one of this device's agents: only this key's agents are read.
      const named = await namedRunnerAgents(
        ctx, key, host,
      );
      for (const agent of [host, ...named]) {
        const busy = await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'running')).take(10);
        const s = await ctx.db.query('agentStatus').withIndex('by_memberId', (q) => q.eq('memberId', agent._id)).unique();
        const doing = !authorize ? RUNNER_UPDATE_REQUIRED : busy.length && s?.doing !== RUNNER_UPDATE_REQUIRED ? s?.doing ?? 'running' : 'idle';
        await setStatus(ctx, agent, { device, runner: true, doing, kit, platform, projects });
        if (!authorize) continue;
        // Expired queued runs are retired a batch at a time, and never offered: the read skips them, so they
        // cannot fill the window that a fresh run has to fit in.
        const now = Date.now();
        for (const r of await ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued')).filter((q) => q.lte(q.field('expiresAt'), now)).take(20)) {
          await expireRun(ctx, r);
        }
        // A run that cannot go yet stays queued and is passed over without using up the 20, so runs behind it still go.
        const { rows: ready } = await takeVisible(
          ctx.db.query('runs').withIndex('by_agentId_and_status', (q) => q.eq('agentId', agent._id).eq('status', 'queued')).filter((q) => q.gt(q.field('expiresAt'), now)),
          20,
          async (r) => {
            // Read once per poll (and only when something is queued), however many runs are checked.
            const folders = await foldersOf(ctx, me.workspaceId);
            if (!(await startersLive(ctx, r))) {
              await failQueued(ctx, r, ASKER_LEFT);
              return false;
            }
            if (!(await stillVisible(ctx, r, agent, folders))) {
              await withhold(ctx, r, agent);
              return false;
            }
            if (await refuseMovedRun(ctx, key, r)) return false;
            const behind = await stillBehind(ctx, r);
            if (behind) {
              await waitFor(ctx, r, behind);
              return false;
            }
            if (!sealed && foreignRun(r, key)) {
              await waitFor(ctx, r, OLD_KIT);
              return false;
            }
            if (!levels && runLevelOf(key, r) === 'chat') {
              await waitFor(ctx, r, OLD_KIT_LEVELS);
              return false;
            }
            if (!(await fitsDevice(ctx, key, folders, r))) {
              await waitFor(ctx, r, SHARED);
              return false;
            }
            return true;
          },
          100,
        );
        for (const r of ready) {
          // A session that no longer fits what the run is about (or has gone stale) is dropped: the run starts fresh.
          const resume = (await resumeStillFits(ctx, r, key)) ? r.resume : undefined;
          if (r.resume && !resume) await ctx.db.patch('runs', r._id, { resume: undefined });
          if (r.waiting) await ctx.db.patch('runs', r._id, { waiting: undefined });
          out.push({ id: r._id, agent: agent.name, via: host.name, prompt: promptFor(r, await ctx.db.get('members', r.requestedBy), key.createdBy, r.instructionsBy && r.instructionsBy !== key.createdBy ? await ctx.db.get('members', r.instructionsBy) : null), cwd: r.cwd, project: r.projectId ? (await ctx.db.get('projects', r.projectId))?.name : undefined, issue: r.issueId, ...(resume ? { resume } : {}) });
        }
      }
    }
    // Runs this device is running that someone has since cancelled and that have not ended. Only this
    // key's runs are read, and finished ones are filtered out before the limit, so they cannot hide these.
    const cancelled = await ctx.db
      .query('runs')
      .withIndex('by_deviceKeyId_and_status', (q) => q.eq('deviceKeyId', key._id).eq('status', 'cancelled'))
      .filter((q) => q.eq(q.field('endedAt'), undefined))
      .take(50);
    return { runs: out, cancelled: cancelled.map((r) => r._id), update: key.updateRequestedAt ?? null };
  },

  /** Claim a queued run. A transaction: exactly one runner wins. Someone else's run is claimed only
   *  by a runner that holds its runs (`hold: true`): one from an older kit hands its process the
   *  device key and lets go of the run when the process exits, whatever it left going. */
  async run_claim(ctx, me, a) {
    const id = ctx.db.normalizeId('runs', need(a, 'id'));
    const run = id ? await ctx.db.get('runs', id) : null;
    if (!run || run.workspaceId !== me.workspaceId) fail('not_found', 'No such run');
    const agent = await ctx.db.get('members', run.agentId);
    if (!agent || agent.agent?.keyId !== me.agent?.keyId) fail('not_found', 'No such run');
    const key = (await ctx.db.get('apiKeys', me.agent!.keyId!))!;
    const folders = await foldersOf(ctx, run.workspaceId);
    // Poll retires refused runs. A direct claim reveals neither their IDs nor their state.
    if (!(await startersLive(ctx, run)) || !(await stillVisible(ctx, run, agent, folders)) || await movedRunRefusal(ctx, key, run) || !(await fitsDevice(ctx, key, folders, run)))
      fail('not_found', 'No such run');
    // A repeated nonce can recover the winning credentials while launch is still pending.
    // A departed starter leaves the original hold in place.
    const nonce = str(a, 'nonce', 200);
    const authorize = a.authorize === true;
    if (authorize && !nonce) fail('bad_request', 'Launch authorisation requires a claim nonce');
    const nonceHash = nonce ? await sha256(nonce) : undefined;
    if (authorize && nonce && run.status === 'running' && run.unstarted === true && run.launchState === 'pending' && run.claimNonceHash === nonceHash && run.deviceKeyId === key._id && (!run.foreignHold || a.hold === true)) {
      const repeated = await repeatClaim(key, run, nonce);
      if (repeated) return repeated;
    }
    if (run.status !== 'queued') return { won: false, status: run.status };
    if (!authorize || !nonce) {
      await waitFor(ctx, run, RUNNER_UPDATE_REQUIRED);
      return { won: false, status: 'queued', reason: RUNNER_UPDATE_REQUIRED };
    }
    // Archiving cancels an agent's queued runs, a batch at a time. One the batches have not reached yet never starts.
    if (agent.archivedAt) {
      await ctx.db.patch('runs', run._id, { status: 'cancelled', endedAt: Date.now() });
      return { won: false, status: 'cancelled' };
    }
    const expired = run.expiresAt <= Date.now();
    if (expired) {
      await failQueued(ctx, run, EXPIRED);
      return { won: false, status: 'failed' };
    }
    // A session that no longer fits is dropped, and the run is offered again to start fresh.
    if (!(await resumeStillFits(ctx, run, key))) {
      await ctx.db.patch('runs', run._id, { resume: undefined });
      return { won: false, status: 'queued' };
    }
    const behind = await stillBehind(ctx, run);
    if (behind) {
      await waitFor(ctx, run, behind);
      return { won: false, status: 'queued' };
    }
    if (a.hold !== true && foreignRun(run, key)) {
      await waitFor(ctx, run, OLD_KIT);
      return { won: false, status: 'queued' };
    }
    // Fixed here, from the device's settings now: lowering someone's level holds for their queued runs too.
    const level = runLevelOf(key, run);
    if (a.levels !== true && level === 'chat') {
      await waitFor(ctx, run, OLD_KIT_LEVELS);
      return { won: false, status: 'queued' };
    }
    const device = clip(a, 'device', 60) ?? fail('bad_request', 'device is required');
    // The run's own token goes to its process instead of the device key. For someone else's run, a
    // runner that asks to hold it also gets a secret it keeps to itself: only its last report lets go
    // of the run, once what the run left going is gone. The owner's own runs narrow nothing, so there
    // is nothing to hold: with no secret, the runner lets go at the end and leaves what they started
    // running (a dev server the owner asked for), as before sealed runs.
    const token = await claimSecret('atlasrun_', key, run, nonce);
    const release = a.hold === true && foreignRun(run, key) ? await claimSecret('atlasrel_', key, run, nonce) : undefined;
    const now = Date.now();
    await ctx.db.patch('runs', run._id, {
      status: 'running', device, claimedBy: clip(a, 'runner', 80), startedAt: now, heartbeatAt: now, deviceKeyId: key._id, heldOn: foreignRun(run, key) ? key._id : undefined, foreignHold: foreignRun(run, key), waiting: undefined,
      tokenHash: await sha256(token), ...(release ? { releaseHash: await sha256(release) } : {}),
      unstarted: true, claimNonceHash: nonceHash, level, launchState: 'pending',
    });
    await setStatus(ctx, agent, { doing: `running ${run.issueId ? 'an issue' : 'a task'}` });
    return { won: true, token, level, ...(release ? { release } : {}) };
  },

  async run_update(ctx, me, a) {
    const id = ctx.db.normalizeId('runs', need(a, 'id'));
    const run = id ? await ctx.db.get('runs', id) : null;
    if (!run || run.workspaceId !== me.workspaceId) fail('not_found', 'No such run');
    const agent = await ctx.db.get('members', run.agentId);
    if (agent?.agent?.keyId !== me.agent?.keyId || (run.status !== 'running' && run.status !== 'cancelled' && !run.endedAt)) fail('not_found', 'No such run');
    const now = Date.now();
    const nonce = str(a, 'nonce', 200);
    if ((run.launchState !== undefined || nonce) && (run.deviceKeyId !== me.agent?.keyId || !nonce || await sha256(nonce) !== run.claimNonceHash)) fail('not_found', 'No such run');
    if (a.launch === true) {
      const pending = run.launchState === 'pending' && !run.endedAt && run.unstarted === true && !run.actedAt;
      const launched = pending && run.status === 'running';
      if (launched) await ctx.db.patch('runs', run._id, { launchState: 'authorized', unstarted: undefined, heartbeatAt: now });
      if (run.launchState === 'pending' && run.status === 'cancelled') {
        if (pending) await cancelPendingLaunch(ctx, run, now);
        if (pending || (run.endedAt && run.releasedAt)) return { launched: false, cancelled: true };
      }
      return { launched };
    }
    const tail = clip(a, 'tail', TAIL_MAX * 2)?.slice(-TAIL_MAX);
    if (a.recover === true) return await recoverRun(ctx, run, tail);
    const status = str(a, 'status', 20);
    const release = str(a, 'release', 200);
    const retain = a.retain === true && run.launchState === 'authorized';
    const releases = !retain && !run.retained && !run.releasedAt && (!run.releaseHash || (!!release && (await sha256(release)) === run.releaseHash));
    if (status === 'done' || status === 'failed' || status === 'cancelled') {
      if (run.endedAt) {
        if (releases && run.releaseHash) await ctx.db.patch('runs', run._id, { releasedAt: now, heldOn: undefined });
        return { status: run.status };
      }
      if (releases) await ctx.db.patch('runs', run._id, { releasedAt: now, heldOn: undefined });
      else if (retain && !run.releasedAt) await ctx.db.patch('runs', run._id, { retained: true });
      const final = run.status === 'cancelled' ? 'cancelled' : status;
      await keepSession(ctx, run, a.session);
      await finish(ctx, run, final, typeof a.exit === 'number' ? a.exit : undefined, tail);
      await setStatus(ctx, agent!, { doing: 'idle' });
      return { status: final };
    }
    const beat = heldRun(run) && (!run.heartbeatAt || now - run.heartbeatAt > 60_000);
    const legacyStarted = run.launchState === undefined && run.unstarted === true;
    if (tail !== undefined || beat || legacyStarted) await ctx.db.patch('runs', run._id, { ...(tail !== undefined ? { tail } : {}), ...(beat ? { heartbeatAt: now } : {}), ...(legacyStarted ? { unstarted: undefined } : {}) });
    return { status: run.status, acted: run.launchState === undefined || !!run.actedAt };
  },

  async message_edit(ctx, me, a) {
    const id = ctx.db.normalizeId('messages', need(a, 'id'));
    const m = id ? await ctx.db.get('messages', id) : null;
    const channel = m && m.workspaceId === me.workspaceId ? await ctx.db.get('channels', m.channelId) : null;
    if (!m || !channel) fail('not_found', 'No such message');
    // editMessage trims, then holds the app's limit.
    const { notTold } = await editMessage(ctx, me, m, channel, await linkMentions(ctx, me, need(a, 'text', Infinity)));
    return {
      ok: true,
      ...(notTold.length ? { notTold: notTold.map((x) => x.name), notToldWhy: 'They cannot see this channel, so they were not told.' } : {}),
    };
  },

  async run_cancel(ctx, me, a) {
    const id = ctx.db.normalizeId('runs', need(a, 'id'));
    const run = id ? await ctx.db.get('runs', id) : null;
    if (!run || run.workspaceId !== me.workspaceId) fail('not_found', 'No such run');
    return { cancelled: await cancelRun(ctx, me, run) };
  },

  async board_update(ctx, me, a) {
    const archived = bool(a, 'archived');
    // Read here too, as boardFor reads it: a restore by id never reaches boardFor.
    const projectRef = projectArg(a);
    // An archived board is found by its id alone, to restore it, and only where this agent could see it.
    const id = ctx.db.normalizeId('boards', need(a, 'id'));
    const shelved = id && archived === false ? await ctx.db.get('boards', id) : null;
    const restoring = shelved?.archived && shelved.workspaceId === me.workspaceId && (await access(ctx, me).can(shelved, 'boards', 'view'));
    if (restoring) await inProject(ctx, me, projectRef, shelved, 'board');
    const board = restoring ? shelved : await boardFor(ctx, me, a, 'edit');
    // An empty name is passed on, and becomes the default name as it does in the app.
    await updateBoard(ctx, me, board, { name: newText(a, 'name', 120), archived });
    const after = (await ctx.db.get('boards', board._id))!;
    return { id: after._id, name: after.name, archived: after.archived };
  },

  async doc_update(ctx, me, a) {
    const doc = await docFor(ctx, me, a);
    await updateDoc(ctx, me, doc, {
      // A database row's page names its row, which takes a longer title than a page does.
      title: newText(a, 'title', doc.databaseRowId ? 2000 : 200),
      icon: a.icon === null ? null : newText(a, 'icon', Infinity, (x) => x),
      archived: bool(a, 'archived'),
      font: knowledgeEnum(a, 'font', ['default', 'sans', 'serif'] as const),
    });
    const after = (await ctx.db.get('docs', doc._id))!;
    return { id: after._id, title: after.title, icon: after.icon ?? null, font: after.font ?? 'default', archived: after.archived };
  },
};

export async function docFor(ctx: Ctx, me: Doc<'members'>, a: Args, options: { creating?: boolean } = {}): Promise<Doc<'docs'>> {
  const ref = need(a, 'id');
  // Read first, so a project that is not text is refused when the id finds the doc too.
  const projectRef = projectArg(a);
  const ac = access(ctx, me);
  const sees = async (x: Doc<'docs'>) => x.workspaceId === me.workspaceId && atLeast((await ac.at(await ac.docPlace(x))).docs, 'view');
  const id = ctx.db.normalizeId('docs', ref);
  const missing = () => fail('not_found', `No doc "${ref}". The docs tool lists them.`);
  const unresolved = () => fail('bad_request', 'Cannot resolve this title safely; use a document ID from docs_page.');
  if (id) {
    const doc = await ctx.db.get('docs', id);
    if (!doc || !(await sees(doc))) return missing();
    await inProject(ctx, me, projectRef, doc, 'doc');
    return doc;
  }
  const project = await projectFor(ctx, me, projectRef);
  const choose = async (rows: Doc<'docs'>[]) => {
    const matches = rows.filter((doc) => doc.projectId === project?._id);
    const visible = await filterAsync(matches, async (doc) => !doc.archived && await sees(doc));
    if (visible.length > 1) unresolved();
    if (visible.length === 1) return visible[0];
    // Reads keep inaccessible titles indistinguishable from missing ones. A title
    // write must not interpret that absence as permission to create a duplicate.
    if (matches.length) {
      if (options.creating) unresolved();
      return missing();
    }
    return null;
  };
  const exact = await ctx.db
    .query('docs')
    .withIndex('by_workspaceId_and_title', (q) => q.eq('workspaceId', me.workspaceId).eq('title', ref))
    .take(501);
  if (exact.length > 500) unresolved();
  const exactMatch = await choose(exact);
  if (exactMatch) return exactMatch;
  // Case-insensitive legacy lookup has no normalized-title index. A saturated
  // scan cannot prove absence or uniqueness, so it must never authorize creation.
  const legacy = await takeVisible(
    ctx.db.query('docs').withIndex('by_workspaceId_and_projectId', (q) => q.eq('workspaceId', me.workspaceId).eq('projectId', project?._id)),
    500,
    (doc) => doc.title.toLowerCase() === ref.toLowerCase(),
    500,
  );
  if (legacy.truncated) unresolved();
  const legacyMatch = await choose(legacy.rows);
  return legacyMatch ?? missing();
}

type CallArgs = { tokenHash: string; agent: string; action: string; args: unknown; session?: SessionRef };

/** The body of `call`, exported so tests can measure what one call reads and writes. */
export async function handleCall(ctx: Ctx, { tokenHash, agent, action, args, session }: CallArgs) {
  const fn = ACTIONS[action];
  if (!fn) fail('bad_request', `Unknown action "${action}". Known: ${Object.keys(ACTIONS).join(', ')}, doc_write`);
  const { ok, retryAfter } = await limiter.limit(ctx, action === 'runner_poll' ? 'runnerPoll' : 'agentWrite', { key: tokenHash });
  if (!ok) fail('rate_limited', `Too many calls; try again in ${Math.ceil((retryAfter ?? 1000) / 1000)}s`);
  const { caller, me } = await agentFor(ctx, tokenHash, agent, RUNNER_ACTIONS.has(action));
  refuse(caller, action);
  const sessionId = !caller.run && session && action !== 'summon' ? await sessionSeen(ctx, me, caller.key, session) : undefined;
  // The runner's own calls are about its runs, so they keep no claim alive.
  if (action !== 'runner_poll' && action !== 'checkin') await setStatus(ctx, me, {}, !caller.run && !session && !RUNNER_ACTIONS.has(action));
  // The run a run's own token speaks for, set from the verified token (never from the arguments): what it
  // posts is recorded against that run.
  const result = await fn(ctx, me, { ...((args ?? {}) as Args), [VERIFIED_RUN]: caller.run?._id, [VERIFIED_SESSION]: sessionId });
  if (!caller.run && session && action === 'summon' && !(result && typeof result === 'object' && 'error' in result))
    await sessionSeen(ctx, me, caller.key, session);
  return result;
}

/** Actions that only read. They run as a query: no writes, no write conflicts, and nothing
 *  for live queries to re-run. The first call under a new name still goes through `call`,
 *  which creates the member. */
/** Board messages for the live feed (agentLive.ts), with the same access rules as `messages`. */
export async function feedMessages(ctx: QueryCtx, me: Doc<'members'>, a: { project?: string; since: number; limit: number; maxText: number }) {
  return (await ACTIONS.messages(ctx as unknown as Ctx, me, { project: a.project, since: String(a.since), limit: a.limit, max_text: a.maxText })) as Awaited<ReturnType<typeof messageOut>>[];
}

export const READ_ACTIONS = new Set(['heartbeat', 'work_queue', 'invites', 'devmode_sites', 'github_status', 'github_proposals', 'release_status', 'release_feeds', 'messages', 'thread', 'issues', 'issue', 'review_list', 'projects', 'members', 'docs', 'doc_read', 'history_search', 'history_session', 'runs', 'boards', 'board_read', 'folders', 'knowledge_search', 'knowledge_fetch', 'docs_page', 'doc_details', 'doc_revisions', 'file_read', 'db_list', 'db_templates', 'db_forms', 'db_schema', 'db_query', 'db_row_page', 'db_row_comments', 'board_comments']);

// Remote OAuth calls carry the current human's grants. They never create a device/agent,
// access private history, drive a runner, or obtain human review authority from MCP.
/** A read action whose call writes, so it goes the write path: a row page's new body, or a query that stores
 *  formula and rollup values first. */
export function readThatWrites(action: string, args: unknown) {
  if (!args || typeof args !== 'object') return false;
  if (action === 'db_row_page') return 'markdown' in args || 'blocks' in args;
  return action === 'db_query' && (args as Args).prepare === true;
}
const REMOTE_READ_ACTIONS = new Set(['knowledge_search', 'knowledge_fetch', 'docs_page', 'docs', 'doc_details', 'doc_revisions', 'file_read', 'projects', 'folders', 'issues', 'issue', 'boards', 'board_read', 'db_list', 'db_templates', 'db_forms', 'db_schema', 'db_query', 'db_row_page']);
const REMOTE_WRITE_ACTIONS = new Set(['doc_metadata', 'doc_move', 'db_create', 'db_property_add', 'db_rows_add', 'db_rows_update', 'db_row_page', 'db_import_sheet', 'board_create', 'board_add', 'board_edit']);
export async function remoteMember(ctx: QueryCtx | MutationCtx, tokenHash: string, action: string, args: Args, edit: boolean) {
  const { principalFor } = await import('./mcpOAuth');
  const principal = await principalFor(ctx, tokenHash);
  if (!principal) fail('unauthorized', 'OAuth access token is invalid or expired');
  if (args.workspaceId !== undefined && args.workspaceId !== principal.workspaceId) fail('forbidden', 'This OAuth token belongs to another workspace');
  if (!edit && readThatWrites(action, args))
    fail('forbidden', action === 'db_query' ? 'Remote MCP cannot prepare a query. Save a view with this filter in the app.' : 'Page writes require the write path');
  if (!(edit ? REMOTE_WRITE_ACTIONS : REMOTE_READ_ACTIONS).has(action)) fail('forbidden', 'This operation is unavailable through remote MCP');
  if (edit && principal.scope !== 'write') fail('forbidden', 'OAuth write scope is required');
  if (action === 'doc_metadata' && args.status === 'approved') fail('forbidden', 'A person must approve knowledge in KRNL OS');
  return principal.member;
}
export const remoteRead = internalQuery({
  args: { tokenHash: v.string(), action: v.string(), args: v.any() }, returns: v.any(),
  handler: async (ctx, a) => {
    const args = knowledgeRecord(a.args);
    const me = await remoteMember(ctx, a.tokenHash, a.action, args, false);
    return ACTIONS[a.action](ctx as unknown as Ctx, me, args);
  },
});
export const remoteCall = internalMutation({
  args: { tokenHash: v.string(), action: v.string(), args: v.any() }, returns: v.any(),
  handler: async (ctx, a) => {
    const args = knowledgeRecord(a.args);
    const me = await remoteMember(ctx, a.tokenHash, a.action, args, true);
    return ACTIONS[a.action](ctx, me, args);
  },
});

/** The body of `read`: null when the agent has not called before (then `call` creates it). */
export async function handleRead(ctx: QueryCtx, { tokenHash, agent, action, args }: CallArgs) {
  if (!READ_ACTIONS.has(action) || readThatWrites(action, args)) fail('bad_request', `"${action}" is not a read`);
  const caller = await callerFor(ctx, tokenHash, agent);
  const { me } = caller;
  if (!me) return { needsMember: true as const };
  refuse(caller, action);
  // The read actions share code with the mutations but never write; a query ctx cannot.
  return { result: await ACTIONS[action](ctx as unknown as Ctx, me, (args ?? {}) as Args) };
}

export const read = internalQuery({
  args: { tokenHash: v.string(), agent: v.string(), action: v.string(), args: v.any() },
  returns: v.any(),
  handler: (ctx, a) => handleRead(ctx, a),
});

/** Everything except doc writes, which need the Node converter (see http.ts). */
export const call = internalMutation({
  args: { tokenHash: v.string(), agent: v.string(), action: v.string(), args: v.any(), session: v.optional(SESSION) },
  returns: v.any(),
  handler: (ctx, a) => handleCall(ctx, a),
});

/** Prepare a doc write: find or create the doc, check edit access. */
export const prepareDocWrite = internalMutation({
  args: { tokenHash: v.string(), agent: v.string(), args: v.any() },
  returns: v.object({ docId: v.id('docs'), created: v.boolean() }),
  handler: async (ctx, { tokenHash, agent, args }) => {
    const { me } = await agentFor(ctx, tokenHash, agent);
    return await prepareDoc(ctx, me, (args ?? {}) as Args);
  },
});

async function prepareDoc(ctx: Ctx, me: Doc<'members'>, a: Args) {
  const ref = str(a, 'id') ?? str(a, 'title', 200);
  if (!ref) fail('bad_request', 'Give a doc id or a title');
  try {
    const d = await docFor(ctx, me, { ...a, id: ref }, { creating: true });
    const ac = access(ctx, me);
    if (!atLeast((await ac.at(await ac.docPlace(d))).docs, 'edit')) fail('forbidden', 'This agent cannot edit that doc');
    return { docId: d._id, created: false };
  } catch (e) {
    if (!(e instanceof ConvexError) || (e.data as { code?: string }).code !== 'not_found') throw e;
    if (a.id !== undefined) throw e;
    const project = await projectFor(ctx, me, str(a, 'project'));
    const folder = await folderFor(access(ctx, me), project, str(a, 'folder', 200));
    // A new doc is seeded with the Markdown directly; nothing to merge into.
    const docId = await createDoc(ctx, me, { projectId: project?._id, folderId: folder?._id, title: str(a, 'title', 200) ?? ref, markdown: str(a, 'markdown', 500_000) ?? '' });
    return { docId, created: true };
  }
}

// A startup report is advisory. It never refreshes the old token, ends the run or releases a hold.
async function recoverRun(ctx: Ctx, run: Doc<'runs'>, tail?: string) {
  const held = run.launchState === 'authorized' && !run.releasedAt;
  if (held && !run.endedAt && tail && !run.tail?.endsWith(tail)) {
    await ctx.db.patch('runs', run._id, { tail: [run.tail, tail].filter(Boolean).join('\n').slice(-TAIL_MAX) });
  }
  return { held };
}
