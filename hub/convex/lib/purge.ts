import { ConvexError } from 'convex/values';
import { components, internal } from '../_generated/api';
import type { Doc, Id, TableNames } from '../_generated/dataModel';
import type { MutationCtx, QueryCtx } from '../_generated/server';
import { activeDeletion } from './access';
import { blockAmbiguousFile, moveStoredFileWorkspace, storedFilesIn } from '../../server/engine/runtime';
import { claimedFileWorkspace, retainPageFile } from '../filesAccess';
import { claimsOf } from './media';
import { stalled } from './moves';
import { takeVisible } from './scan';
import { isDeleted } from './threads';

/*
 * Deleting for good. Nothing here is reachable from a client: `purge` runs inside the internal
 * mutations in convex/deletions.ts, and callers come later.
 *
 * Two parts. `cascade` says, for every table in the schema, how its rows hang off a parent. The
 * walk (`purge`) follows it from one root (a doc, a project, a workspace, an account...) and removes
 * everything beneath, children before parents, the root last. tests/purge-map.test.ts fails when a
 * table is missing from the map, when the map names an index or field the schema does not have, and
 * when a table points at something deletable without saying what happens to it. A new table cannot be
 * added without saying how it is deleted.
 */

/** What a purge can start from, and the table that root is a row of. */
export const ROOTS = {
  doc: 'docs',
  database: 'databases',
  row: 'databaseRows',
  board: 'boards',
  channel: 'channels',
  message: 'messages',
  issue: 'issues',
  project: 'projects',
  workspace: 'workspaces',
  user: 'users',
} as const satisfies Record<Doc<'deletions'>['kind'], TableNames>;
export type RootKind = keyof typeof ROOTS;
export type PurgeRoot = { [K in RootKind]: { kind: K; id: Id<(typeof ROOTS)[K]> } }[RootKind];

/** The most rows (and files) one call removes. A call that stops short schedules the next. */
export const PURGE_BATCH = 500;
/** The most children read at once from a table that has none of its own. */
const READ_BATCH = 100;

/**
 * How a table's rows are found from a parent. `eq` names the index fields to fix, each with the
 * parent field that supplies the value (`_id` is the parent's own id), so a link can use the first
 * fields of any index. `held` is the other direction: the parent holds the child's id in that field
 * (a database row holds its page). A link with `keep` is followed for reachability only: those rows
 * stay when the parent goes, and the reason is the text.
 */
export type Link =
  | { parent: TableNames; index: string; eq: Record<string, string>; keep?: string }
  | { parent: TableNames; held: string };

/**
 * What an export does with a table (convex/exports.ts). Every table says, so a table cannot be added
 * without saying whether its rows leave the server, to whom, and which of their fields never do.
 * - `in` says whose export carries the rows: a workspace's (owners and admins), or a person's own.
 *   They are read under the exporter's access, so what is exported is never more than the app shows.
 * - `never` names the fields removed from every row first: hashes, sealed credentials, codes, anything
 *   that is a secret or is used for sign-in. tests/purge-map.test.ts fails on a secret-looking field
 *   that is neither here nor in a skipped table.
 * - `skip` leaves the table out, and says why.
 */
export type ExportRule = { in: readonly ('workspace' | 'personal')[]; never: readonly string[] } | { skip: string };

/** Rows that go in a workspace export, and only there. */
const workspaceRows = (...never: string[]): ExportRule => ({ in: ['workspace'], never });
/** Rows that go in a person's own export, and only there. */
const ownRows = (...never: string[]): ExportRule => ({ in: ['personal'], never });
/** Rows that go in both: a workspace export, and the export of the person they are about or by. */
const sharedRows = (...never: string[]): ExportRule => ({ in: ['workspace', 'personal'], never });
/** A table no export carries. */
const leftOut = (skip: string): ExportRule => ({ skip });

export type Entry = {
  /** What the export does with this table. */
  export: ExportRule;
  /** The kind of purge that can start at this table. */
  root?: RootKind;
  /** The ways its rows are found from a parent. Every one is walked, in this order. */
  parents: Link[];
  /** Fields that hold a stored file. The file goes with the row, unless another row still claims it. */
  files?: string[];
  /** Fields that point at something deletable and are not a link, each with what happens to the pointer. */
  references?: Record<string, string>;
  /** Why no root reaches this table: it belongs to no workspace and no person. */
  unowned?: string;
};

/** Rows whose `field` holds the parent's id, found through `index`. */
const under = (parent: TableNames, index: string, field: string): Link => ({ parent, index, eq: { [field]: '_id' } });
const inWorkspace = (index: string): Link => under('workspaces', index, 'workspaceId');
/** Rows found through an index that starts with the workspace and then the project. */
const inProject = (index: string): Link => ({
  parent: 'projects',
  index,
  eq: { workspaceId: 'workspaceId', projectId: '_id' },
});
/** Everything filed in a folder stays in its project, so a project's folders reach it too. */
const inFolder = under('folders', 'by_folderId', 'folderId');

/*
 * Every table, in the order a walk visits them under one parent. Ways in come first, so a purge
 * cuts access before it removes what that access led to. Rows are found by index, never by filter.
 */
export const cascade: Record<TableNames, Entry> = {
  // Ways in: keys, connections, codes and grants.
  apiKeys: {
    export: workspaceRows('tokenHash', 'hint'),
    parents: [inWorkspace('by_workspaceId')],
    references: {
      scope:
        "a workspace API key's projects (KOB-144); one that is gone gives its agent nothing there (access.ts, ownPerms checks the project is live) and Settings leaves it out",
    },
  },
  runRefusals: {
    export: leftOut('a receipt that a run was refused for someone; the app shows it nowhere'),
    parents: [under('apiKeys', 'by_deviceKeyId_and_starterId', 'deviceKeyId')],
  },
  mcpGrants: {
    export: leftOut(
      'a connection belongs to the person who approved it, and only they see it; its codes and tokens are secrets',
    ),
    parents: [under('users', 'by_userId', 'userId'), inWorkspace('by_workspaceId')],
  },
  mcpCodes: {
    export: leftOut('secrets only: hashed one-time codes'),
    parents: [under('mcpGrants', 'by_grantId', 'grantId')],
  },
  mcpTokens: {
    export: leftOut('secrets only: hashed access and refresh tokens'),
    parents: [under('mcpGrants', 'by_grantId', 'grantId')],
  },
  pairings: {
    export: leftOut('a one-time device code that lapses in minutes: a hash and a label, no content'),
    parents: [inWorkspace('by_workspaceId')],
  },
  roomCodes: {
    export: workspaceRows('code', 'display'),
    parents: [inWorkspace('by_workspaceId'), inProject('by_workspaceId_and_projectId')],
  },
  grants: {
    export: workspaceRows(),
    parents: [inWorkspace('by_workspaceId_and_projectId'), inProject('by_workspaceId_and_projectId')],
  },

  // People and their devices.
  members: {
    export: sharedRows(),
    parents: [
      inWorkspace('by_workspaceId_and_kind'),
      {
        parent: 'users',
        index: 'by_userId_and_workspaceId',
        eq: { userId: '_id' },
        keep: 'what a person wrote stays in a shared workspace; deleting an account anonymises the member instead',
      },
    ],
  },
  agentStatus: {
    export: leftOut('what an agent is doing right now; rebuilt when it checks in'),
    parents: [inWorkspace('by_workspaceId')],
  },
  agentSessions: {
    export: leftOut('the resume ids of agent conversations on a device; the app shows them nowhere'),
    parents: [under('members', 'by_agentId_and_conversation_and_audience', 'agentId')],
  },
  liveSessions: {
    export: leftOut('which Claude Code and Codex sessions a device has open; only the device owner sees them'),
    parents: [under('members', 'by_agentId_and_cliSessionId', 'agentId')],
    references: {
      issueId: 'the issue it last claimed, shown only while that claim is still its own; one that is gone shows nothing (liveSessions.ts, claimedBy)',
    },
  },
  // The inbox. An item goes with whatever it points at, as well as with the person it was for.
  notifications: {
    export: leftOut("each person's inbox: only its recipient sees it"),
    parents: [
      under('members', 'by_recipientId_and_doneAt', 'recipientId'),
      under('messages', 'by_messageId', 'messageId'),
      under('issues', 'by_issueId', 'issueId'),
      under('docs', 'by_docId', 'docId'),
      under('runs', 'by_runId', 'runId'),
      under('channels', 'by_channelId', 'channelId'),
      under('boards', 'by_boardId', 'boardId'),
      under('boardComments', 'by_boardCommentId', 'boardCommentId'),
    ],
    references: {
      issueIds:
        'the issues a grouped notice names (KOB-52); one that is gone hides it from the inbox (access.ts, seesNotice), and it goes with its recipient',
    },
  },

  // Projects, and the folders that group what is in them.
  projects: {
    export: workspaceRows('whatChanged', 'whatChangedLease', 'whatChangedOpen', 'whatsTrueLease'),
    root: 'project',
    parents: [inWorkspace('by_workspaceId_and_order')],
    references: {
      moving: 'where its docs, databases and boards are moving (moveKnowledge.ts); neither project can be deleted until they are there',
      movingIn: 'the project moving its docs, databases and boards into this one; neither can be deleted until they are here',
    },
  },
  folders: {
    export: workspaceRows(),
    parents: [
      inWorkspace('by_workspaceId_and_projectId_and_order'),
      inProject('by_workspaceId_and_projectId_and_order'),
    ],
  },

  // Chat.
  channels: {
    export: workspaceRows(),
    root: 'channel',
    parents: [inWorkspace('by_workspaceId_and_projectId'), inProject('by_workspaceId_and_projectId'), inFolder],
  },
  messages: {
    export: sharedRows(),
    root: 'message',
    // No link from a thread root to its replies: purging one message must not take other people's
    // replies with it. A root that still has replies is refused (see `refusalFor`). A channel or a
    // workspace takes every message, replies included, through its own link.
    parents: [inWorkspace('by_workspaceId'), under('channels', 'by_channelId', 'channelId')],
    references: {
      issueId: 'a chat line about an issue stays in its channel when the issue goes',
      parentId: 'a root with replies is refused, so no reply is left pointing at a root that went',
    },
  },

  // Issues, and what is filed against them.
  issues: {
    export: workspaceRows(),
    root: 'issue',
    parents: [
      inWorkspace('by_workspaceId'),
      under('projects', 'by_projectId_and_status_and_rank', 'projectId'),
      inFolder,
    ],
    references: {
      workQueue: 'it lists the issues it waits on; one that is gone is simply not waited for',
      parentId: 'an issue deleted for good leaves its family first (deleteForever.ts), and a project takes parent and sub-issues together',
      duplicateOf: 'the issue it was closed as a duplicate of; one that is gone is simply not linked',
    },
  },
  issueDescriptions: { export: workspaceRows(), parents: [under('issues', 'by_issueId_and_revision', 'issueId')] },
  issueActivity: {
    export: sharedRows(),
    parents: [under('issues', 'by_issueId', 'issueId')],
    references: {
      relatedIssueId: 'the activity stays with its own issue; only administrators see it once the related issue is gone',
    },
  },
  issueMedia: { export: workspaceRows(), files: ['storageId'], parents: [under('issues', 'by_issueId', 'issueId')] },
  reviews: { export: workspaceRows(), parents: [under('issues', 'by_issueId_and_round', 'issueId')] },
  // An old key of an issue that moved goes with the issue alone. The project the key was in may go first, and the key
  // still holds a pull request that only refers to it (github.ts).
  issueMoves: { export: workspaceRows(), parents: [under('issues', 'by_issueId', 'issueId')] },
  retiredKeys: { export: workspaceRows(), parents: [under('projects', 'by_projectId_and_key', 'projectId')] },
  // A person's saved filters go with their project; they point at no issue.
  issueViews: {
    export: leftOut("a person's saved filters and sort for a list: settings, private to their owner, with no content"),
    parents: [under('projects', 'by_projectId_and_memberId', 'projectId')],
  },
  sites: { export: workspaceRows(), parents: [under('projects', 'by_projectId', 'projectId')] },
  siteConnections: {
    export: leftOut('secrets only: hashed tokens of browsers that may pin on a site'),
    parents: [under('sites', 'by_siteId_and_memberId', 'siteId')],
  },
  pins: {
    export: workspaceRows(),
    parents: [under('issues', 'by_issueId', 'issueId'), under('sites', 'by_siteId_and_route', 'siteId')],
  },

  // GitHub. The installation belongs to the workspace; a repository and its links to a project.
  githubInstallations: { export: workspaceRows(), parents: [inWorkspace('by_workspaceId')] },
  githubConnectionAttempts: {
    export: leftOut('private GitHub setup progress without credentials'),
    parents: [
      under('projects', 'by_projectId_and_memberId', 'projectId'),
      under('members', 'by_memberId', 'memberId'),
    ],
  },
  githubRepos: { export: workspaceRows(), parents: [under('projects', 'by_projectId', 'projectId')] },
  workingRules: {
    export: workspaceRows(),
    parents: [
      under('workspaces', 'by_workspaceId_and_projectId', 'workspaceId'),
      under('projects', 'by_projectId', 'projectId'),
    ],
  },
  // What a repository sends to a linked what changed? product. It holds no credential: the link's is on the project.
  releaseFeeds: {
    export: workspaceRows(),
    parents: [under('projects', 'by_projectId_and_productId', 'projectId'), under('githubRepos', 'by_githubRepoId_and_productId', 'githubRepoId')],
  },
  releaseFeedQueue: {
    export: leftOut('changes on their way to what changed?, which GitHub and what changed? both keep'),
    parents: [under('releaseFeeds', 'by_feedId_and_state', 'feedId')],
  },
  releaseSends: {
    export: leftOut('tries on their way to what changed?, each gone within two minutes'),
    parents: [under('projects', 'by_projectId_and_until', 'projectId')],
  },
  githubReleaseReceipts: {
    export: leftOut('internal GitHub release delivery receipts'),
    parents: [under('workspaces', 'by_workspaceId', 'workspaceId')],
  },
  releaseCommandAttempts: {
    export: leftOut('private provider command attempts and replies'),
    parents: [under('workspaces', 'by_workspaceId', 'workspaceId')],
  },
  githubLinks: {
    export: workspaceRows(),
    parents: [
      under('issues', 'by_issueId', 'issueId'),
      under('projects', 'by_projectId_and_repoId_and_mergedAt', 'projectId'),
    ],
  },
  githubStrays: {
    export: leftOut('a pull request GitHub sent from a repository no project is connected to; GitHub has it'),
    parents: [under('projects', 'by_projectId_and_repoId', 'projectId')],
  },
  githubProposals: {
    export: leftOut('suggestions from GitHub waiting for a person to accept or dismiss; GitHub has the pull requests'),
    parents: [
      under('issues', 'by_issueId_and_repoId_and_number', 'issueId'),
      under('projects', 'by_projectId_and_mergedAt', 'projectId'),
    ],
  },
  changelogEntries: {
    export: workspaceRows(),
    parents: [under('projects', 'by_projectId_and_publishedAt', 'projectId')],
    references: { issueIds: 'the issues a release finished; one that is gone is left out of the list when it is read' },
  },
  // The what's true? product a project's docs are kept true in. Its sealed token never leaves the server.
  whatsTrueLinks: {
    export: workspaceRows('credential', 'tokenId'),
    parents: [under('projects', 'by_projectId', 'projectId')],
  },
  whatsTrueEvents: {
    export: leftOut("events what's true? sent, kept so each is acted on once; what's true? keeps the records"),
    parents: [under('projects', 'by_projectId_and_eventId', 'projectId')],
    references: { issueId: 'the issue an event opened; a close finds it gone and moves nothing' },
  },
  githubDeliveries: {
    export: leftOut('webhook deliveries already handled; they name no workspace'),
    parents: [],
    unowned: 'webhook deliveries already handled, kept a week; they name no workspace',
  },

  // Docs. A page is also found from the database row or template that holds it.
  docs: {
    export: workspaceRows(),
    root: 'doc',
    parents: [
      inWorkspace('by_workspaceId'),
      inProject('by_workspaceId_and_projectId'),
      under('docs', 'by_parentId', 'parentId'),
      inFolder,
      { parent: 'databaseRows', held: 'pageId' },
      { parent: 'databaseTemplates', held: 'pageId' },
    ],
    references: {
      databaseRowId: 'the row holds its page by pageId, and the page goes with it',
      archivedWith: 'it names the page it was archived with; a page that is gone is not restored with',
      supersededBy: 'it names the page that replaced this one; the pointer is left as it was',
    },
  },
  docEdits: {
    export: leftOut('typing not yet folded into its page; the page already holds it'),
    parents: [under('docs', 'by_docId', 'docId')],
  },
  docRevisions: { export: workspaceRows(), parents: [under('docs', 'by_docId_and_revision', 'docId')] },
  docLinks: {
    export: workspaceRows(),
    parents: [under('docs', 'by_fromId', 'fromId'), under('docs', 'by_toId', 'toId')],
  },
  docMedia: {
    export: workspaceRows(),
    files: ['storageId'], references: { retainedPlace: 'folder removal carries the restrictions forward, and project purge removes its claims' },
    parents: [inWorkspace('by_workspaceId'), under('docs', 'by_docId', 'docId')],
  },

  // Databases.
  databases: {
    export: workspaceRows(),
    root: 'database',
    parents: [inWorkspace('by_workspaceId'), inProject('by_workspaceId_and_projectId'), inFolder],
  },
  databaseRows: {
    export: workspaceRows(),
    root: 'row',
    parents: [under('databases', 'by_databaseId', 'databaseId')],
    references: {
      parentId: 'a sub-item is deleted with its row by deleteForever.ts (deleteRow), deepest first, each a purge of its own',
      ancestors: 'the rows above a sub-item, which deleteRow deletes from the bottom up',
    },
  },
  databaseComments: { export: sharedRows(), parents: [under('databaseRows', 'by_rowId', 'rowId')] },
  databaseRelationEdges: {
    export: workspaceRows(),
    parents: [
      under('databaseRows', 'by_sourceId_and_propertyId', 'sourceId'),
      under('databaseRows', 'by_targetId', 'targetId'),
    ],
  },
  databaseViews: { export: workspaceRows(), parents: [under('databases', 'by_databaseId', 'databaseId')] },
  databaseForms: {
    export: workspaceRows('token', 'tokenHash'),
    parents: [under('databases', 'by_databaseId', 'databaseId')],
  },
  databaseTemplates: { export: workspaceRows(), parents: [under('databases', 'by_databaseId', 'databaseId')] },
  databaseConfirmations: {
    export: leftOut('a bulk edit waiting to be confirmed; it lapses on its own'),
    parents: [under('databases', 'by_databaseId', 'databaseId')],
    references: { targets: 'rows a preview named; one gone since makes the confirm ask for a fresh preview' },
  },
  issueBulkJobs: {
    export: leftOut('a bulk change in flight, forgotten a day after it ends; what it changed is on the issues'),
    parents: [inWorkspace('by_workspaceId')],
  },
  issueBulkPieces: {
    export: leftOut('the issue ids of a bulk change in flight, forgotten with it'),
    parents: [under('issueBulkJobs', 'by_jobId_and_index', 'jobId')],
    references: { issueIds: 'an issue gone since is skipped, as it is in any bulk change' },
  },
  databaseImports: {
    export: leftOut('an import in flight; the rows it added are in the database'),
    parents: [under('databases', 'by_databaseId', 'databaseId')],
  },
  databaseImportChunks: {
    export: leftOut('the uploaded rows of an import in flight, kept until it ends'),
    parents: [under('databaseImports', 'by_importId_and_offset', 'importId')],
  },
  databaseChanges: {
    export: workspaceRows(),
    // A row deleted for good takes its history with it; an undo of a change that touched it skips it.
    parents: [under('databases', 'by_databaseId_and_batchId', 'databaseId'), under('databaseRows', 'by_rowId', 'rowId')],
    references: {
      undoDatabaseId:
        'it can name another database, for a change made here to a row there; that row keeps its own history, as the rest of that database does',
    },
  },

  // Boards.
  boards: {
    export: workspaceRows(),
    root: 'board',
    parents: [inWorkspace('by_workspaceId'), inProject('by_workspaceId_and_projectId'), inFolder],
  },
  boardOps: { export: workspaceRows(), parents: [under('boards', 'by_boardId', 'boardId')] },
  boardComments: { export: sharedRows(), parents: [under('boards', 'by_boardId', 'boardId')] },
  boardMedia: {
    export: workspaceRows(),
    files: ['storageId'],
    parents: [under('boards', 'by_boardId_and_name', 'boardId')],
  },

  // Runs: found from the workspace, the project, and each thing a run was started from.
  runs: {
    export: workspaceRows('tokenHash', 'releaseHash', 'claimNonceHash', 'heldOn', 'audience', 'resume'),
    parents: [
      inWorkspace('by_workspaceId_and_status'),
      under('projects', 'by_projectId', 'projectId'),
      under('issues', 'by_issueId', 'issueId'),
      under('channels', 'by_channelId', 'channelId'),
      under('messages', 'by_threadId', 'threadId'),
    ],
    references: {
      threadQuotaId: 'the inherited quota stays with the run, which belongs to the conversation where it reports',
    },
  },

  runIssues: {
    export: leftOut('which issues a run was given at once; the run names them in its prompt'),
    parents: [under('runs', 'by_runId', 'runId'), under('issues', 'by_issueId_and_agentId_and_runOrder', 'issueId')],
  },

  // A person's own History: nothing in it belongs to a workspace.
  historySessions: { export: ownRows(), parents: [under('users', 'by_userId_and_endedAt', 'userId')] },
  historyNodes: {
    export: leftOut('a slim copy of the sessions for the map; rebuilt from them'),
    parents: [under('users', 'by_userId_and_endedAt', 'userId'), under('historySessions', 'by_sessionId', 'sessionId')],
  },
  historyMessages: { export: ownRows(), parents: [under('historySessions', 'by_sessionId_and_seq', 'sessionId')] },
  historyItems: { export: ownRows(), parents: [under('historySessions', 'by_sessionId', 'sessionId')] },

  // Errors the app reported (KOB-39). One that names a workspace goes with it; the rest name no one.
  clientErrors: {
    export: leftOut('errors the app reported about itself; they hold no workspace content'),
    parents: [inWorkspace('by_workspaceId')],
  },
  staleDigests: {
    export: leftOut('the days the stale-issue digest ran: dates, counts and how far it had got'),
    parents: [],
    unowned: 'the days the stale-issue digest ran, for every workspace at once; a row names no person',
  },
  errorDigests: {
    export: leftOut('the days the error digest ran: dates, counts and the ids of the workspaces told'),
    parents: [],
    unowned: 'the days the error digest ran, for every workspace at once; a row names no person',
    references: { told: 'the workspaces told that day; one that is gone was told already, and the day goes after 90 days' },
  },

  // The log of what was deleted: a workspace's own rows go with it.
  deletions: {
    export: leftOut('the log of what was deleted: ids and counts only'),
    parents: [inWorkspace('by_workspaceId')],
    references: {
      by: 'who asked is kept as an id, even once that person or workspace is gone',
      rowPlace: 'the verified page scope is used during a row purge and cleared when it finishes',
    },
  },

  // The roots at the top: a workspace, and a person.
  workspaces: {
    export: sharedRows(),
    root: 'workspace',
    parents: [],
    references: {
      createdBy: 'it names the person who made the workspace, for the cap on making them; once their account is deleted it names nobody',
      deletion: 'it names the owner who asked for the deletion; the workspace goes before that person could',
    },
  },
  users: {
    export: ownRows('tokenIdentifier', 'previousTokenIdentifier'),
    root: 'user',
    parents: [],
    references: { lastWorkspaceId: 'a hint about which workspace to open first; sign-in falls back to another' },
  },
  mcpClients: {
    export: leftOut('apps registered to connect over MCP; a registration names no workspace and no person'),
    parents: [],
    unowned: 'apps registered to connect over MCP; a registration names no workspace and no person',
  },
  signIns: {
    export: leftOut('when a sign-in session started: a WorkOS session id and a time, gone after a day'),
    parents: [],
    unowned: 'when a sign-in session started, to ask for a recent sign-in before deleting; it names no workspace or person',
  },
  ssoCodes: {
    export: leftOut('secrets only: hashed one-time sign-in codes'),
    parents: [],
    unowned: 'one-time sign-in codes for what changed?, gone 60 seconds after they are made; they name no workspace',
  },
  ssoSessions: {
    export: leftOut('which app a WorkOS session id was handed to, for checking and ending it'),
    parents: [],
    unowned: 'a WorkOS session id and the app it went to, gone 30 days after last use; they name no workspace or person',
  },
};

/**
 * Tables the engine and its components add to the app's own. The walk does not read these as rows of
 * its own; the text says what becomes of each. A test keeps this list equal to the engine's.
 */
export const engineTables: Record<string, string> = {
  '_storage': 'stored files: removed with ctx.storage.delete, so the bytes go once the transaction commits',
  '_scheduled_functions': 'scheduled calls: run, then swept by the jobs sweep',
  'prosemirrorSync/snapshots': 'the editor text of a page: removed with the page, by the component',
  'prosemirrorSync/deltas': 'the editor steps of a page: removed with the page, by the component',
  'rateLimiter/rateLimits': 'counters that expire on their own',
  'rateLimiter/pendingUpdates': 'counters that expire on their own',
};

/* ------------------------------------------------------------------ the map as a graph */

type Edge = { child: TableNames; link: Link };

/** What is found under each table: the links that are followed when a parent goes, in map order. */
const edges = new Map<TableNames, Edge[]>();
for (const [child, entry] of Object.entries(cascade) as [TableNames, Entry][]) {
  for (const link of entry.parents) {
    if ('keep' in link && link.keep) continue;
    const list = edges.get(link.parent) ?? [];
    list.push({ child, link });
    edges.set(link.parent, list);
  }
}
export const edgesOf = (table: TableNames): readonly Edge[] => edges.get(table) ?? [];
const isLeaf = (table: TableNames) => edgesOf(table).length === 0;

/** Every table a purge from `table` reaches, itself included. */
export function reachableFrom(table: TableNames): Set<TableNames> {
  const seen = new Set<TableNames>([table]);
  for (const t of seen) for (const { child } of edgesOf(t)) seen.add(child);
  return seen;
}

/* ------------------------------------------------------------------ the walk */

type Row = { _id: string; [field: string]: any };
type Counts = { rows: number; files: number; bytes: number };
/** A row whose children are being removed. `edge` is the next link under it to walk. */
type Frame = { table: TableNames; id: string; row: Row | null; edge: number };

/*
 * The cascade names tables and indexes as text, and a test checks every one against the schema, so
 * the walk reads and deletes through this untyped view. Purge is internal: no member is asking, so
 * access refuses nothing, and there is no visibility to walk with takeVisible. It reads every row.
 */
type Loose = {
  query(table: string): {
    withIndex(index: string, range: (q: any) => any): { take(n: number): Promise<Row[]> } & AsyncIterable<Row>;
  };
  get(table: string, id: string): Promise<Row | null>;
  delete(table: string, id: string): Promise<void>;
};
const loose = (ctx: MutationCtx) => ctx.db as unknown as Loose;

const cost = (table: TableNames) => 1 + (cascade[table].files?.length ?? 0);
const keyOf = (table: string, id: string) => `${table}/${id}`;

async function children(
  db: Loose,
  table: TableNames,
  link: Extract<Link, { index: string }>,
  frame: Frame,
  take: number,
) {
  const fixed: [string, unknown][] = [];
  for (const [field, from] of Object.entries(link.eq)) {
    const value = from === '_id' ? frame.id : frame.row?.[from];
    // The parent row is already gone (a purge started again after its root went): this link needs it.
    if (value === undefined) return [];
    fixed.push([field, value]);
  }
  return await db
    .query(table)
    .withIndex(link.index, (q) => fixed.reduce((range, [field, value]) => range.eq(field, value), q))
    .take(take);
}

/** A file goes when the last row that claims it does. */
async function dropFile(ctx: MutationCtx, storageId: Id<'_storage'>, counts: Counts) {
  if ((await claimsOf(ctx, storageId)).count > 0) return;
  const file = await ctx.db.system.get('_storage', storageId);
  if (!file) return;
  // The engine's own delete: the metadata goes now, and the bytes once this transaction has committed.
  await ctx.storage.delete(storageId);
  counts.files++;
  counts.bytes += file.size;
}

async function removeRow(ctx: MutationCtx, table: TableNames, row: Row, counts: Counts) {
  // Removing one claim must not authorise any of the others, even between purge batches.
  for (const field of cascade[table].files ?? []) {
    const id = row[field] as Id<'_storage'> | undefined;
    if (id && (await claimsOf(ctx, id)).count > 1) await blockAmbiguousFile(id);
  }
  await loose(ctx).delete(table, row._id);
  counts.rows++;
  // The text a page is being edited into is kept by the editor component, apart from the page row.
  if (table === 'docs') await ctx.runMutation(components.prosemirrorSync.lib.deleteDocument, { id: row._id });
  for (const field of cascade[table].files ?? [])
    if (row[field]) await dropFile(ctx, row[field] as Id<'_storage'>, counts);
}

/**
 * Sweep files recorded against the workspace. Move surviving claims' storage accounting out of the
 * workspace so the next batch advances past them. True when there are none left to examine.
 */
async function dropUnclaimedFiles(ctx: MutationCtx, workspaceId: string, counts: Counts, room: number) {
  const files = await storedFilesIn(workspaceId, room);
  for (const file of files) {
    const id = file.id as Id<'_storage'>;
    const claimedIn = await claimedFileWorkspace(ctx, id);
    if (claimedIn && claimedIn !== workspaceId && await ctx.db.get('workspaces', claimedIn)) {
      await moveStoredFileWorkspace(id, claimedIn);
      continue;
    }
    await ctx.storage.delete(id);
    counts.files++;
    counts.bytes += file.size;
  }
  return files.length < room;
}

/**
 * One pass over everything beneath the root: depth first, children before parents, stopping when the
 * call's room is used up. Nothing is remembered between passes. The data is the cursor: what has gone
 * is gone, and the next pass walks the same links and finds what is left. So the root is only removed
 * by a pass that found every link beneath it empty, and a row written under it meanwhile is caught
 * by the pass that comes after. True when the root has been removed.
 */
async function pass(ctx: MutationCtx, root: PurgeRoot, counts: Counts, batch: number, rowPlace?: Doc<'deletions'>['rowPlace']): Promise<boolean> {
  const db = loose(ctx);
  const room = () => batch - counts.rows - counts.files;
  const rootTable = ROOTS[root.kind];
  const stack: Frame[] = [{ table: rootTable, id: root.id, row: await db.get(rootTable, root.id), edge: 0 }];
  // The rows on the stack, so a row that is its own ancestor is walked once rather than for ever.
  const open = new Set([keyOf(rootTable, root.id)]);
  const push = (table: TableNames, row: Row) => {
    stack.push({ table, id: row._id, row, edge: 0 });
    open.add(keyOf(table, row._id));
  };

  while (stack.length) {
    const frame = stack[stack.length - 1];
    const below = edgesOf(frame.table);
    if (frame.edge >= below.length) {
      // Everything beneath is gone: the row goes too.
      if (room() < cost(frame.table)) return false;
      if (frame.table === 'projects' && frame.row) {
        const projectId = frame.id as Id<'projects'>;
        const claims = ctx.db.query('docMedia').withIndex('by_retained_project', q => q.eq('workspaceId', frame.row!.workspaceId).eq('retainedPlace.projectId', projectId));
        for await (const claim of claims) {
          if (room() < cost('docMedia')) return false;
          await removeRow(ctx, 'docMedia', claim, counts);
        }
      }
      if (room() < cost(frame.table)) return false;
      if (frame.table === 'workspaces' && frame.row && !(await dropUnclaimedFiles(ctx, frame.id, counts, room() - 1)))
        return false;
      if (frame.row) await removeRow(ctx, frame.table, frame.row, counts);
      open.delete(keyOf(frame.table, frame.id));
      stack.pop();
      continue;
    }
    if (room() < 1) return false;
    const { child, link } = below[frame.edge];

    if ('held' in link) {
      const id = frame.row?.[link.held];
      const held = typeof id === 'string' ? await db.get(child, id) : null;
      if (held && !open.has(keyOf(child, held._id))) push(child, held);
      else frame.edge++;
      continue;
    }

    if (isLeaf(child)) {
      // Nothing hangs off these rows: take a batch and remove it.
      const rows = await children(
        db,
        child,
        link,
        frame,
        Math.max(1, Math.min(READ_BATCH, Math.floor(room() / cost(child)))),
      );
      if (!rows.length) {
        frame.edge++;
        continue;
      }
      for (const row of rows) {
        if (room() < cost(child)) return false;
        const scope = rowPlace && stack[1]?.table === 'docs' && stack[1].id === rowPlace.docId && stack[1].row?.workspaceId === row.workspaceId
          ? { projectId: rowPlace.projectId, folderId: rowPlace.folderId, restrictedTo: rowPlace.restrictedTo } : undefined;
        if (child === 'docMedia' && await retainPageFile(ctx, row as Doc<'docMedia'>, stack, scope)) {
          batch--;
          continue;
        }
        await removeRow(ctx, child, row, counts);
      }
      continue;
    }

    // Rows with children of their own are walked one at a time. Enough are read that one is not on the stack.
    const rows = await children(db, child, link, frame, stack.length + 1);
    const next = rows.find((row) => !open.has(keyOf(child, row._id)));
    if (next) push(child, next);
    else frame.edge++;
  }
  return true;
}

/* ------------------------------------------------------------------ what a purge would take */

/** The most rows a census reads before it answers "at least". */
export const CENSUS_ROWS = 2000;
/** The page titles a census keeps, for the confirm dialog to name. */
const CENSUS_PAGES = 10;

export type Census = {
  /** Rows beneath the root, the root itself left out, by table. */
  rows: Partial<Record<TableNames, number>>;
  /** Stored files those rows hold. One another row still claims stays, so this is the most that goes. */
  files: number;
  /** The census stopped at CENSUS_ROWS, so there is at least this much. */
  more: boolean;
  /** The titles of the first pages beneath the root. */
  pages: string[];
};

/**
 * What a purge from `root` would remove, found through the links the walk takes, with nothing
 * removed. The confirm dialog reads it, so it stops after `limit` rows (CENSUS_ROWS) and says so.
 */
export async function census(ctx: QueryCtx, root: PurgeRoot, limit = CENSUS_ROWS): Promise<Census> {
  const db = ctx.db as unknown as Loose;
  const out: Census = { rows: {}, files: 0, more: false, pages: [] };
  const rootTable = ROOTS[root.kind];
  const top = await db.get(rootTable, root.id);
  if (!top) return out;
  const seen = new Set([keyOf(rootTable, root.id)]);
  const files = new Set<string>();
  const stack: Frame[] = [{ table: rootTable, id: root.id, row: top, edge: 0 }];
  let read = 0;
  while (stack.length) {
    const frame = stack.pop()!;
    for (const { child, link } of edgesOf(frame.table)) {
      let found: Row[];
      if ('held' in link) {
        const id = frame.row?.[link.held];
        const held = typeof id === 'string' ? await db.get(child, id) : null;
        found = held ? [held] : [];
      } else found = await children(db, child, link, frame, limit - read + 1);
      for (const row of found) {
        if (seen.has(keyOf(child, row._id))) continue;
        if (read++ >= limit) return { ...out, more: true, files: files.size };
        seen.add(keyOf(child, row._id));
        out.rows[child] = (out.rows[child] ?? 0) + 1;
        for (const field of cascade[child].files ?? []) if (row[field]) files.add(row[field] as string);
        if (child === 'docs' && out.pages.length < CENSUS_PAGES) out.pages.push(String(row.title ?? ''));
        if (!isLeaf(child)) stack.push({ table: child, id: row._id, row, edge: 0 });
      }
    }
  }
  return { ...out, files: files.size };
}

/* ------------------------------------------------------------------ what a purge refuses */

/** A run in either of these states is still wanted by a device's runner. */
const LIVE_RUNS: Doc<'runs'>['status'][] = ['queued', 'running'];
/** How many live runs are counted before the answer is "that many or more". */
const LIVE_RUNS_SHOWN = 100;

/**
 * Whether a row hangs beneath the root. It follows the row's own links upward, through the same map
 * the walk goes down: a link where the row holds its parent's id in a field. Links that point down
 * from a parent (held) are not followed. The workspace link is skipped unless the root is a workspace,
 * since every row is in one.
 */
async function isBeneath(db: Loose, table: TableNames, row: Row, root: PurgeRoot, seen = new Set<string>()) {
  if (seen.has(keyOf(table, row._id))) return false;
  seen.add(keyOf(table, row._id));
  for (const link of cascade[table].parents) {
    if ('held' in link || link.keep) continue;
    const field = Object.keys(link.eq).find((f) => link.eq[f] === '_id');
    const id = field ? row[field] : undefined;
    if (typeof id !== 'string') continue;
    if (link.parent === ROOTS[root.kind] && id === root.id) return true;
    if (link.parent === 'workspaces') continue;
    const parent = await db.get(link.parent, id);
    if (parent && (await isBeneath(db, link.parent, parent, root, seen))) return true;
  }
  return false;
}

/**
 * The queued and running runs beneath the root. Purge deletes runs with everything else, and a run
 * that a device is working on would vanish under its runner. Reading every run of the workspace in
 * those two states is bounded by what can be live at once; each is then placed under the root or not.
 */
async function liveRunsUnder(ctx: MutationCtx, root: PurgeRoot) {
  const none = { count: 0, more: false };
  const table = ROOTS[root.kind];
  // An account, a doc, a database and a board have no run beneath them.
  if (!reachableFrom(table).has('runs')) return none;
  const db = loose(ctx);
  const workspaceId = root.kind === 'workspace' ? root.id : (await db.get(table, root.id))?.workspaceId;
  // The root is already gone: this purge was started before and checked then.
  if (typeof workspaceId !== 'string') return none;
  let count = 0;
  let more = false;
  for (const status of LIVE_RUNS) {
    const found = await takeVisible(
      db
        .query('runs')
        .withIndex('by_workspaceId_and_status', (q) => q.eq('workspaceId', workspaceId).eq('status', status)),
      LIVE_RUNS_SHOWN - count,
      (run) => isBeneath(db, 'runs', run, root),
    );
    count += found.rows.length;
    more ||= found.truncated;
  }
  return { count, more };
}

/**
 * Why this root cannot be purged now, or null. Checked when a purge starts, before anything is
 * written, so a refusal changes nothing.
 * - A message with replies: its replies are other people's, and are not taken with it. Step 2 leaves
 *   an empty "deleted" line there instead. Once the last reply is gone, the message can be purged.
 * - A live run beneath the root: stop it first.
 */
export async function refusalFor(ctx: MutationCtx, root: PurgeRoot): Promise<string | null> {
  if (root.kind === 'message') {
    const reply = await loose(ctx)
      .query('messages')
      .withIndex('by_parentId', (q) => q.eq('parentId', root.id))
      .take(1);
    if (reply.length) return 'This message has replies; step 2 replaces it with a deleted line instead';
  }
  const live = await liveRunsUnder(ctx, root);
  if (live.count) return `Stop the runs on this first (${live.count}${live.more ? '+' : ''} running or queued)`;
  return null;
}

/* ------------------------------------------------------------------ calls */

export type PurgeProgress = {
  deletionId: Id<'deletions'>;
  /** The root and everything beneath it is gone. */
  done: boolean;
  /** What this call removed. */
  removed: Counts;
};

const PURGE_RETRY_MS = 5 * 60_000;
const MERGE_LOGS = 32;

async function queuePurgeStep(ctx: MutationCtx, deletionId: Id<'deletions'>) {
  const next = await ctx.scheduler.runAfter(0, internal.deletions.step, { deletionId });
  return { next, retryAt: Date.now() + PURGE_RETRY_MS };
}

export async function recoverPurges(ctx: MutationCtx) {
  const now = Date.now();
  const logs = await ctx.db.query('deletions').withIndex('by_finishedAt_and_retryAt', (q) =>
    q.eq('finishedAt', undefined).lte('retryAt', now)).take(16);
  for (const log of logs) {
    const current = await activeDeletion(ctx, log.rootId);
    const retry = current?._id === log._id && await stalled(ctx, log.next);
    await ctx.db.patch('deletions', log._id, retry
      ? await queuePurgeStep(ctx, log._id)
      : { retryAt: now + PURGE_RETRY_MS });
  }
}

/**
 * Remove a root and everything beneath it, up to PURGE_BATCH rows and files in this call. When more is
 * left the call schedules the next (internal.deletions.step), which carries on until nothing is. The
 * first call writes the `deletions` log row; later ones add to it. Nothing about the thing is logged
 * but its kind and id, who asked, and how much went.
 */
export async function purge(
  ctx: MutationCtx,
  root: PurgeRoot,
  options: {
    by?: Id<'members'> | Id<'users'>;
    deletionId?: Id<'deletions'>;
    rowPlace?: Doc<'deletions'>['rowPlace'];
    /** What is left of PURGE_BATCH when one call deletes several things (KOB-146): they share it, and what does
     *  not fit carries on in the background as a big one does. */
    budget?: { left: number };
  } = {},
): Promise<PurgeProgress> {
  let log = await activeDeletion(ctx, root.id);
  // A superseded step or a log that went with its workspace has no work left.
  if (options.deletionId && options.deletionId !== log?._id)
    return { deletionId: options.deletionId, done: true, removed: { rows: 0, files: 0, bytes: 0 } };
  if (!options.deletionId && log && !(await stalled(ctx, log.next)))
    return { deletionId: log._id, done: false, removed: { rows: 0, files: 0, bytes: 0 } };
  if (!log) {
    const why = await refusalFor(ctx, root);
    if (why) throw new ConvexError({ code: 'conflict', message: why });
    const table = ROOTS[root.kind];
    // A workspace or an account is logged apart from any workspace, so its row outlasts it.
    const workspaceId =
      root.kind === 'workspace' || root.kind === 'user'
        ? undefined
        : ((await loose(ctx).get(table, root.id))?.workspaceId as Id<'workspaces'> | undefined);
    const id = await ctx.db.insert('deletions', {
      kind: root.kind,
      rootId: root.id,
      workspaceId,
      by: options.by,
      startedAt: Date.now(),
      rowPlace: options.rowPlace,
      rows: 0,
      files: 0,
      bytes: 0,
    });
    log = (await ctx.db.get('deletions', id))!;
  }
  // Old writers could leave multiple logs. Roll their committed counts into the current one, in batches.
  const logs = await ctx.db.query('deletions').withIndex('by_rootId_and_finishedAt', (q) =>
    q.eq('rootId', root.id).eq('finishedAt', undefined)).order('desc').take(MERGE_LOGS + 1);
  const totals = { rows: log.rows, files: log.files, bytes: log.bytes };
  for (const duplicate of logs.slice(1)) {
    totals.rows += duplicate.rows;
    totals.files += duplicate.files;
    totals.bytes += duplicate.bytes;
    await ctx.db.patch('deletions', duplicate._id, {
      rows: 0, files: 0, bytes: 0, finishedAt: Date.now(), next: undefined, retryAt: undefined, supersededBy: log._id,
    });
  }
  // A reply's row goes last, in whichever call finishes it; its thread is seen to then (replyGone).
  const parentId = root.kind === 'message' ? (await ctx.db.get('messages', root.id))?.parentId : undefined;
  const removed: Counts = { rows: 0, files: 0, bytes: 0 };
  const done = logs.length <= MERGE_LOGS && await pass(ctx, root, removed, options.budget?.left ?? PURGE_BATCH, log.rowPlace);
  if (options.budget) options.budget.left -= removed.rows + removed.files;
  // The next batch's job is kept, so asking again can tell a deletion that stopped from one still going.
  const step = done ? { next: undefined, retryAt: undefined, finishedAt: Date.now() } : await queuePurgeStep(ctx, log._id);
  await ctx.db.patch('deletions', log._id, {
    rows: totals.rows + removed.rows,
    files: totals.files + removed.files,
    bytes: totals.bytes + removed.bytes,
    ...step,
    ...(done ? { rowPlace: undefined } : {}),
  });
  if (done && parentId) await replyGone(ctx, parentId, options.by ?? log.by);
  return { deletionId: log._id, done, removed };
}

/** A reply has gone for good: its thread counts one fewer, and a deleted root left with no replies goes too (KOB-35). */
async function replyGone(ctx: MutationCtx, rootId: Id<'messages'>, by: Id<'members'> | Id<'users'> | undefined) {
  const root = await ctx.db.get('messages', rootId);
  if (!root) return;
  const left = await ctx.db
    .query('messages')
    .withIndex('by_parentId', (q) => q.eq('parentId', rootId))
    .take(1);
  const empty = isDeleted(root) && !left.length;
  if (empty && !(await refusalFor(ctx, { kind: 'message', id: rootId })))
    await purge(ctx, { kind: 'message', id: rootId }, { by });
  else await ctx.db.patch('messages', rootId, { replyCount: Math.max(0, (root.replyCount ?? 1) - 1) });
}

/** The root a log row started from. */
export function rootOf(ctx: MutationCtx, log: Doc<'deletions'>): PurgeRoot | null {
  const id = ctx.db.normalizeId(ROOTS[log.kind], log.rootId);
  return id ? ({ kind: log.kind, id } as PurgeRoot) : null;
}
