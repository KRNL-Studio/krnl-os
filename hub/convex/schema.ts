import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
import { propertyTypes } from '../shared/databases';
import { SORT_KEYS } from '../shared/issueView';

export const databaseProperty = v.object({
  id: v.string(),
  name: v.string(),
  type: v.union(...propertyTypes.map((t) => v.literal(t))),
  settings: v.optional(v.any()),
});

/*
 * Atlas is rooms inside rooms. A workspace is the outer room (a team: "KRNL");
 * a project is a room inside it ("Vale by ResumeGuru"). Either can have codes,
 * and a code is how you get in: enter it, and you become a member with the
 * access that code carries.
 *
 * Everyone who can act in a workspace is a member — a person or an agent — so
 * authors, assignees and mentions all point at `members`, never at users.
 */

// What a member may do with one kind of thing. Higher levels include lower.
export const level = v.union(v.literal('none'), v.literal('view'), v.literal('comment'), v.literal('edit'));

export const perms = v.object({
  chat: level,
  issues: level,
  docs: level,
  boards: level,
  // 'view' sees agents and runs; 'edit' may summon them and manage agents.
  agents: level,
});

export const role = v.union(v.literal('owner'), v.literal('admin'), v.literal('member'), v.literal('guest'));

export const issueStatus = v.union(
  // Issues an agent files wait here for a person to accept, merge or decline them (KOB-126).
  v.literal('triage'),
  v.literal('backlog'),
  v.literal('todo'),
  v.literal('in_progress'),
  v.literal('in_review'),
  v.literal('done'),
  v.literal('canceled'),
);

// The filters and sort of a saved issues view: shared/issueView.ts says what each one means.
export const issueViewShape = v.object({
  q: v.string(),
  who: v.union(v.literal('all'), v.literal('me'), v.literal('agents'), v.literal('none')),
  folder: v.string(),
  pins: v.boolean(),
  stale: v.optional(v.boolean()), // added with KOB-129: views saved before it have none
  labels: v.array(v.string()),
  priorities: v.array(v.number()),
  statuses: v.array(issueStatus),
  sort: v.union(v.null(), v.object({ by: v.union(...SORT_KEYS.map((k) => v.literal(k))), dir: v.union(v.literal('asc'), v.literal('desc')) })),
});

export const messageKind = v.union(
  v.literal('note'),
  v.literal('question'),
  v.literal('result'),
  v.literal('status'),
  v.literal('system'),
);

// What a purge starts from (lib/purge.ts). The map there keeps this list and its own roots the same.
export const deletionKind = v.union(
  v.literal('doc'),
  v.literal('database'),
  v.literal('row'),
  v.literal('board'),
  v.literal('channel'),
  v.literal('message'),
  v.literal('issue'),
  v.literal('project'),
  v.literal('workspace'),
  v.literal('user'),
);

export const runStatus = v.union(
  v.literal('queued'),
  v.literal('running'),
  v.literal('done'),
  v.literal('failed'),
  v.literal('cancelled'),
);

/* How far a run reaches on its device (KOB-11). A chat run has the KRNL OS tools only: no shell, no files.
   An edit run also has a shell and files, in the device's projects folder. */
export const runLevel = v.union(v.literal('chat'), v.literal('edit'));

export const runSettings = v.object({
  allowed: v.array(v.id('members')),
  // Each allowed person's level (KOB-11): `level` for every agent on the device not named in `agents`. A person
  // allowed before levels existed has no entry and keeps edit; runLimits.update gives everyone it saves an entry.
  levels: v.optional(v.array(v.object({
    memberId: v.id('members'),
    level: runLevel,
    agents: v.optional(v.array(v.object({ agentId: v.id('members'), level: runLevel }))),
  }))),
  dailyLimit: v.number(),
  overrides: v.array(v.object({ memberId: v.id('members'), limit: v.union(v.number(), v.null()) })),
  // Runs the agents on this device may start in a rolling day, the owner's own agents too (runs.ts,
  // chainFor). Absent means the default of 30.
  agentDailyLimit: v.optional(v.number()),
  // People besides the owner whose messages are pushed into the owner's running sessions on this device (KOB-15,
  // agentLive.ts sessionPush). The owner and the owner's own agents always are. Absent means nobody else.
  push: v.optional(v.array(v.id('members'))),
});

/* A pin's element, every stable signal at once, so it can be found again after the page changes
   (src/devmode/embed/target.ts, `describe` and `locate`). */
export const pinTarget = v.object({
  tag: v.string(),
  testId: v.optional(v.string()),
  domId: v.optional(v.string()),
  role: v.optional(v.string()), // the accessible role and name
  name: v.optional(v.string()),
  text: v.optional(v.string()),
  css: v.array(v.string()), // most specific last
  rect: v.object({ x: v.number(), y: v.number(), w: v.number(), h: v.number() }), // page coordinates
  point: v.object({ x: v.number(), y: v.number() }), // where inside the element, 0 to 1
});

export const pinPage = v.object({
  title: v.string(),
  viewport: v.object({ w: v.number(), h: v.number(), dpr: v.number() }),
  scrollY: v.number(),
  theme: v.optional(v.union(v.literal('light'), v.literal('dark'))),
  userAgent: v.string(),
});

// What led up to the pin: recent console errors, failed or slow requests, and clicks and page changes.
export const pinEvidence = v.object({
  console: v.array(v.object({ level: v.string(), text: v.string(), at: v.number() })),
  network: v.array(v.object({ method: v.string(), url: v.string(), status: v.number(), ms: v.number(), at: v.number() })),
  steps: v.array(v.object({ kind: v.string(), label: v.string(), at: v.number() })),
});

/** One linked what changed? product. `tokenId` and `workspaceId` are there when KRNL OS made the product and token
 *  itself (Enable releases): the token's id, and the what changed? workspace it lives in, which revoking it needs.
 *  Links made by hand have neither. `name` and `slug` are what what changed? last said, for the product switcher;
 *  links saved before KOB-43 have neither until the product is next opened. */
export const whatChangedLink = v.object({
  origin: v.string(),
  productId: v.string(),
  credential: v.string(),
  tokenId: v.optional(v.string()),
  workspaceId: v.optional(v.string()),
  name: v.optional(v.string()),
  slug: v.optional(v.string()),
  // The change to the project's links that saved this one (its lease id), so a try refused while it was being
  // replaced counts that change once, before and after it is saved (releaseFeeds.ts, KOB-35).
  change: v.optional(v.string()),
});

/** An Enable releases that has not settled (KOB-119), recorded before what changed? is asked to make its token. `id`
 *  names the enable there, so its token can be revoked without KRNL OS ever having seen it. `subject` is the WorkOS
 *  user who pressed Enable, in whose name it is ended, and `tries` counts the later tries to end it. */
export const whatChangedOpen = v.object({
  operation: v.optional(v.id('releaseCommandAttempts')),
  id: v.string(),
  origin: v.string(),
  workspaceId: v.string(),
  subject: v.string(),
  at: v.number(),
  tries: v.number(),
});

export default defineSchema({
  databaseRelationEdges: defineTable({
    sourceId: v.id('databaseRows'),
    propertyId: v.string(),
    targetId: v.id('databaseRows'),
    databaseId: v.id('databases'),
  })
    .index('by_sourceId_and_propertyId', ['sourceId', 'propertyId'])
    .index('by_targetId', ['targetId']),
  databaseForms: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    name: v.string(),
    fields: v.array(v.object({ propertyId: v.string(), label: v.string(), help: v.string(), required: v.boolean() })),
    defaults: v.any(),
    thankYou: v.string(),
    redirect: v.optional(v.string()),
    // Accepted submissions a day; the default is FORM_DAILY_DEFAULT (databaseFormLimits.ts).
    dailyLimit: v.optional(v.number()),
    enabled: v.boolean(),
    tokenHash: v.optional(v.string()),
    token: v.optional(v.string()),
    publishedBy: v.optional(v.id('members')),
    actorId: v.id('members'),
  })
    .index('by_databaseId', ['databaseId'])
    .index('by_tokenHash', ['tokenHash']),
  databaseTemplates: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    name: v.string(),
    values: v.any(),
    pageId: v.optional(v.id('docs')),
    order: v.number(),
  }).index('by_databaseId', ['databaseId']),
  databaseConfirmations: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    by: v.id('members'),
    signature: v.string(),
    targets: v.array(v.object({ rowId: v.id('databaseRows'), snapshot: v.string() })),
    totalMatched: v.number(),
    cursor: v.union(v.string(), v.null()),
    batchId: v.string(),
    expiresAt: v.number(),
  }).index('by_databaseId', ['databaseId']),
  databaseComments: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    rowId: v.id('databaseRows'),
    body: v.string(),
    by: v.id('members'),
  }).index('by_rowId', ['rowId']),
  databases: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    folderId: v.optional(v.id('folders')),
    name: v.string(),
    icon: v.optional(v.string()),
    description: v.string(),
    properties: v.array(databaseProperty),
    rowCount: v.number(),
    nextSequence: v.number(),
    storedComputed: v.optional(v.array(v.string())),
    computedLeases: v.optional(v.array(v.object({ propertyId: v.string(), expiresAt: v.number() }))),
    /** When the next refresh of stored formulas that read now() is due. See lib/databaseComputed.ts. */
    timeRefreshAt: v.optional(v.number()),
    computedRelations: v.optional(v.array(v.string())),
    defaultTemplateId: v.optional(v.id('databaseTemplates')),
    watchers: v.optional(v.array(v.id('members'))),
    createdBy: v.id('members'),
    archived: v.boolean(),
    conversion: v.optional(
      v.object({
        propertyId: v.string(),
        batchId: v.string(),
        cursor: v.union(v.string(), v.null()),
        target: databaseProperty,
      }),
    ),
  })
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId'])
    .index('by_folderId', ['folderId'])
    .index('by_workspaceId', ['workspaceId']),
  databaseRows: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    values: v.any(),
    order: v.number(),
    createdBy: v.id('members'),
    editedBy: v.id('members'),
    editedAt: v.number(),
    archived: v.boolean(),
    sequence: v.number(),
    pageId: v.optional(v.id('docs')),
    parentId: v.optional(v.id('databaseRows')),
    ancestors: v.optional(v.array(v.id('databaseRows'))),
    hierarchyOrder: v.optional(v.array(v.number())),
    searchText: v.string(),
    computedErrors: v.optional(v.any()),
    pendingConversion: v.optional(
      v.object({ propertyId: v.string(), batchId: v.string(), value: v.any(), searchText: v.string() }),
    ),
  })
    .index('by_databaseId', ['databaseId'])
    .index('by_databaseId_and_parentId', ['databaseId', 'parentId'])
    .index('by_databaseId_and_sequence', ['databaseId', 'sequence'])
    .searchIndex('search_text', { searchField: 'searchText', filterFields: ['workspaceId', 'databaseId'] }),
  databaseViews: defineTable({
    databaseId: v.id('databases'),
    workspaceId: v.id('workspaces'),
    name: v.string(),
    type: v.union(
      v.literal('table'),
      v.literal('board'),
      v.literal('list'),
      v.literal('gallery'),
      v.literal('calendar'),
      v.literal('timeline'),
    ),
    config: v.any(),
    order: v.number(),
    visibility: v.optional(v.union(v.literal('shared'), v.literal('personal'))),
    createdBy: v.optional(v.id('members')),
  }).index('by_databaseId', ['databaseId']),
  databaseChanges: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    rowId: v.id('databaseRows'),
    propertyId: v.string(),
    kind: v.optional(v.literal('created')),
    before: v.any(),
    after: v.any(),
    by: v.id('members'),
    at: v.number(),
    batchId: v.string(),
    undoDatabaseId: v.optional(v.id('databases')),
    derived: v.optional(v.boolean()),
    undoneBy: v.optional(v.string()),
    // Set on the record an undo writes, so later undos do not count it as a later edit.
    undo: v.optional(v.boolean()),
    pending: v.optional(v.boolean()), relationDatabaseId: v.optional(v.string()),
  })
    .index('by_rowId', ['rowId'])
    .index('by_databaseId_and_batchId', ['databaseId', 'batchId'])
    .index('by_undoDatabaseId_and_batchId', ['undoDatabaseId', 'batchId']),
  // A bulk change too big for one call (KOB-153, convex/issueBulk.ts), which goes on in pieces of BULK_MAX issues:
  // `change` once for each piece, then `tell` once for the whole, then `seen` for each piece, then `done`.
  issueBulkJobs: defineTable({
    workspaceId: v.id('workspaces'),
    by: v.id('members'),
    kind: v.union(v.literal('update'), v.literal('undo')),
    change: v.optional(
      v.object({
        status: v.optional(issueStatus),
        priority: v.optional(v.number()),
        assigneeId: v.optional(v.union(v.id('members'), v.null())),
        dueDate: v.optional(v.union(v.string(), v.null())),
        addLabels: v.optional(v.array(v.string())),
        removeLabels: v.optional(v.array(v.string())),
      }),
    ),
    total: v.number(),
    pieces: v.number(),
    phase: v.union(v.literal('change'), v.literal('tell'), v.literal('seen'), v.literal('done')),
    next: v.number(), // the piece the current phase has reached
    processed: v.number(),
    updated: v.number(),
    kept: v.number(),
    skipped: v.number(),
    undone: v.optional(v.boolean()),
    updatedAt: v.number(),
  }).index('by_workspaceId', ['workspaceId']),
  // One piece of a job: the issues it covers, and as JSON what Undo needs and who is told at the end.
  issueBulkPieces: defineTable({
    jobId: v.id('issueBulkJobs'),
    index: v.number(),
    issueIds: v.array(v.id('issues')),
    undo: v.optional(v.string()),
    told: v.optional(v.string()),
  }).index('by_jobId_and_index', ['jobId', 'index']),

  // A CSV or Sheets import that runs on the server (convex/databaseImports.ts). The chunks hold the
  // uploaded rows until the import ends.
  databaseImports: defineTable({
    workspaceId: v.id('workspaces'),
    databaseId: v.id('databases'),
    createdBy: v.id('members'),
    batchId: v.string(),
    status: v.union(
      v.literal('uploading'),
      v.literal('checking'),
      v.literal('writing'),
      v.literal('done'),
      v.literal('failed'),
    ),
    total: v.number(),
    received: v.number(),
    // Rows checked while `checking`, rows added while `writing`.
    done: v.number(), sourceNeeded: v.optional(v.number()), workerId: v.optional(v.id('_scheduled_functions')),
    columns: v.array(v.union(v.string(), v.null())),
    headers: v.optional(v.array(v.string())),
    keyProperty: v.optional(v.string()),
    added: v.number(),
    updated: v.number(),
    // Row numbers as a spreadsheet counts them (the header is row 1). Only the first are kept.
    errors: v.array(v.object({ row: v.number(), message: v.string() })),
    errorCount: v.number(),
    message: v.optional(v.string()),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
  }).index('by_databaseId', ['databaseId']),
  databaseImportChunks: defineTable({
    importId: v.id('databaseImports'),
    offset: v.number(),
    records: v.union(v.string(), v.array(v.array(v.string()))), originalRecords: v.optional(v.string()),
  }).index('by_importId_and_offset', ['importId', 'offset']),
  users: defineTable({
    // Optional so rows made while sign-in ran on Convex Auth still validate;
    // those rows have none and are never matched to a WorkOS session.
    tokenIdentifier: v.optional(v.string()),
    name: v.string(),
    email: v.optional(v.string()),
    avatarUrl: v.optional(v.string()),
    lastWorkspaceId: v.optional(v.id('workspaces')),
    // The sign-in this account used before it moved to another WorkOS environment.
    previousTokenIdentifier: v.optional(v.string()),
    // When this person's history watcher last said it was on (atlas-history.mjs watch), and whether it labels with
    // their Claude and has a TypeSafe key for Jev to check the labels. Never the key itself.
    historyWatch: v.optional(v.object({ at: v.number(), claude: v.boolean(), jev: v.boolean() })),
    // Deleting this account was asked for (KOB-17, convex/accountDeletion.ts). Until `at` it can be cancelled by
    // signing in; then it is purged. `job` is the scheduled purge.
    deletion: v.optional(v.object({ at: v.number(), requestedAt: v.number(), job: v.id('_scheduled_functions') })),
    // The Terms this person accepted, and when (KOB-16, shared/legal.ts). A newer version asks again.
    terms: v.optional(v.object({ version: v.number(), at: v.number() })),
  })
    .index('by_tokenIdentifier', ['tokenIdentifier'])
    .index('by_email', ['email']),

  workspaces: defineTable({
    name: v.string(),
    color: v.string(),
    createdBy: v.id('users'),
    // An owner asked for this workspace to be deleted (KOB-17, convex/workspaceDeletion.ts). Until `at` it is
    // read-only and an owner can cancel; then it is purged. `job` is the scheduled purge.
    deletion: v.optional(
      v.object({ at: v.number(), requestedAt: v.number(), by: v.id('users'), job: v.id('_scheduled_functions') }),
    ),
    // true once an owner or admin turns Triage on in Settings (KOB-162). Absent means off (KOB-174).
    agentTriage: v.optional(v.boolean()),
  }).index('by_createdBy', ['createdBy']), // the per-account cap on creating workspaces

  projects: defineTable({
    // The project's what changed? products, one link each (KOB-43). A link saved before a project could hold several
    // is one object rather than a list; `linksOf` (whatChanged.ts) reads both, and every save writes a list.
    whatChanged: v.optional(v.union(whatChangedLink, v.array(whatChangedLink))),
    // The change to those links going on now, if any (whatChanged.ts claim): one at a time per project.
    // `productId` is the product it changes, when that is one the project has already (KOB-35).
    whatChangedLease: v.optional(v.object({ id: v.string(), until: v.number(), productId: v.optional(v.string()) })),
    // Enables whose token may be live in what changed? with no link holding it (whatChanged.ts endEnable). The project
    // cannot be deleted for good while one is here.
    whatChangedOpen: v.optional(v.array(whatChangedOpen)),
    // The change to its what's true? link going on now, if any (whatsTrue.ts claim): one at a time per project.
    whatsTrueLease: v.optional(v.object({ id: v.string(), until: v.number() })),
    workspaceId: v.id('workspaces'),
    name: v.string(),
    key: v.string(), // issue prefix: "VAL" -> VAL-12
    color: v.string(),
    description: v.optional(v.string()),
    status: v.union(v.literal('active'), v.literal('paused'), v.literal('done'), v.literal('archived')),
    nextIssueNumber: v.number(),
    order: v.number(),
    // Set when Delete forever starts on it and the rest goes in the background (deleteForever.ts), with the log of
    // that deletion. Meanwhile nobody reads or adds to it, and nothing restores it or moves into it; asking again
    // carries on a deletion that stopped.
    deletingAt: v.optional(v.number()),
    deletionId: v.optional(v.id('deletions')),
    // Its docs, databases and boards moving to another project before it is deleted (moveKnowledge.ts): the folder
    // made for them there, each of its folders' copies, and the job moving the next batch.
    moving: v.optional(
      v.object({
        to: v.id('projects'),
        top: v.id('folders'),
        folders: v.array(v.object({ from: v.id('folders'), to: v.id('folders') })),
        next: v.optional(v.id('_scheduled_functions')),
      }),
    ),
    // The project whose docs, databases and boards are moving into this one.
    movingIn: v.optional(v.id('projects')),
    // A person said this project has no code, so it needs no GitHub repository and shows no banner asking for one
    // (KOB-128).
    noRepository: v.optional(v.boolean()),
  }).index('by_workspaceId_and_order', ['workspaceId', 'order']),

  members: defineTable({
    workspaceId: v.id('workspaces'),
    kind: v.union(v.literal('human'), v.literal('agent')),
    userId: v.optional(v.id('users')), // humans only
    name: v.string(),
    role,
    // Agents run on someone's device, through Claude Code or Codex signed in
    // with their own subscription. A named agent ("Scout") has standing
    // instructions and borrows a device agent ("claude-code@macbook") to run.
    agent: v.optional(
      v.object({
        runtime: v.literal('local'),
        instructions: v.optional(v.string()),
        // Who last wrote the instructions. Only the device owner's reach a run as rules; anyone else's, and
        // instructions from before this was kept, reach it fenced as data (KOB-130).
        instructionsBy: v.optional(v.id('members')),
        hostId: v.optional(v.id('members')), // the device agent a named agent runs as
        createdBy: v.id('members'),
        keyId: v.optional(v.id('apiKeys')),
      }),
    ),
    removed: v.optional(v.boolean()),
    // A name a session made up, merged into its device agent (KOB-13, members.ts mergeAgent). It stays on what it
    // wrote, and a call under it speaks as that agent.
    mergedInto: v.optional(v.id('members')),
    // An agent an owner or admin put away (KOB-3): off the Agents page and the pickers, refused when a key
    // calls with its name, its name kept on what it wrote. Restoring it clears both.
    archivedAt: v.optional(v.number()),
    archivedBy: v.optional(v.id('members')),
  })
    .index('by_workspaceId_and_kind', ['workspaceId', 'kind'])
    // A workspace's owners, for the daily error digest (convex/clientErrors.ts).
    .index('by_workspaceId_and_role_and_kind_and_removed', ['workspaceId', 'role', 'kind', 'removed'])
    .index('by_workspaceId_and_name', ['workspaceId', 'name'])
    .index('by_agentKeyId', ['agent.keyId']) // Both device agents and their named agents.
    .index('by_workspaceId_and_agentKeyId_and_hostId', ['workspaceId', 'agent.keyId', 'agent.hostId'])
    .index('by_userId_and_workspaceId', ['userId', 'workspaceId']),

  /* What a member can reach. One row per room: projectId absent means the whole
     workspace. A guest who came in through a project code holds only that
     project's row. */
  grants: defineTable({
    workspaceId: v.id('workspaces'),
    memberId: v.id('members'),
    projectId: v.optional(v.id('projects')),
    perms,
  })
    .index('by_memberId_and_projectId', ['memberId', 'projectId'])
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId']),

  /* Room codes. Entering one makes you a member with this role and these perms,
     scoped to the project when it has one. */
  roomCodes: defineTable({
    code: v.string(), // "KRNL-7Q4X", stored normalised: upper case, no dash
    display: v.string(),
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    role,
    perms,
    createdBy: v.id('members'),
    uses: v.number(),
    maxUses: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    revoked: v.boolean(),
  })
    .index('by_code', ['code'])
    .index('by_workspaceId', ['workspaceId'])
    // The codes of one project, for deleting it (lib/purge.ts).
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId']),

  /* Folders group a project's channels, issues, docs and boards (Marketing, Admin, and
     inside them Campaigns, Q4…). Everything in a folder stays in the project: issues keep
     the project's numbers. A folder with no `restrictedTo` is open to everyone who can see
     the project; one with a list only to those members, and to owners and admins. A list
     covers everything below it, so a subfolder is never wider than its parent
     (lib/access.ts, `access`). */
  folders: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    parentId: v.optional(v.id('folders')),
    name: v.string(),
    order: v.number(), // among its siblings
    restrictedTo: v.optional(v.array(v.id('members'))),
  }).index('by_workspaceId_and_projectId_and_order', ['workspaceId', 'projectId', 'order']),

  channels: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    folderId: v.optional(v.id('folders')),
    name: v.string(),
    topic: v.optional(v.string()),
    lastMessageAt: v.optional(v.number()),
    // Archived by an owner or admin (KOB-35): out of the lists, and nobody posts until it is restored.
    archivedAt: v.optional(v.number()),
  })
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId'])
    .index('by_folderId', ['folderId']),

  messages: defineTable({
    workspaceId: v.id('workspaces'),
    channelId: v.id('channels'),
    parentId: v.optional(v.id('messages')), // thread replies point at the root
    authorId: v.id('members'),
    body: v.string(), // markdown
    kind: messageKind,
    mentions: v.array(v.id('members')),
    needsReply: v.optional(v.boolean()),
    // A question that reached nobody: it mentioned no one who could hear it, and no thread or agent owner took it.
    noOneAsked: v.optional(v.boolean()),
    resolved: v.optional(v.boolean()),
    issueId: v.optional(v.id('issues')),
    runId: v.optional(v.id('runs')),
    sessionId: v.optional(v.id('liveSessions')), // the agent session that posted it, so replies find it (KOB-13)
    editedAt: v.optional(v.number()),
    deletedAt: v.optional(v.number()), // a deleted root kept for its replies (messages.ts, removeMessage)
    replyCount: v.optional(v.number()),
    lastReplyAt: v.optional(v.number()),
    voices: v.optional(v.array(v.id('members'))), // on a thread's root: everyone who has spoken in it (lib/threads.ts)
    createdAt: v.optional(v.number()), // when it was really said, for imported history
  })
    .index('by_workspaceId', ['workspaceId'])
    .index('by_channelId_and_parentId', ['channelId', 'parentId'])
    // Every index ends in _creationTime, so this reads "messages in a channel since t" with a range, not a scan.
    .index('by_channelId', ['channelId'])
    .index('by_parentId', ['parentId'])
    .searchIndex('search_body', { searchField: 'body', filterFields: ['workspaceId'] }),

  issues: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    folderId: v.optional(v.id('folders')),
    number: v.number(),
    title: v.string(),
    description: v.optional(v.string()), // markdown
    descriptionRevision: v.optional(v.number()), // counts description edits, so a stale save is refused
    descriptionBy: v.optional(v.id('members')), // who wrote the current description; the creator when unset
    status: issueStatus,
    priority: v.number(), // 0 none, 1 urgent, 2 high, 3 medium, 4 low
    assigneeId: v.optional(v.id('members')),
    creatorId: v.id('members'),
    workQueue: v.optional(
      v.object({
        dependsOn: v.array(v.id('issues')),
        reviewerId: v.id('members'),
        budgetMinutes: v.number(),
        maxAttempts: v.number(),
        attempts: v.number(),
        revision: v.number(),
        state: v.union(
          v.literal('queued'),
          v.literal('working'),
          v.literal('in_review'),
          v.literal('accepted'),
          v.literal('canceled'),
        ),
        claimedBy: v.optional(v.id('members')),
        expiresAt: v.optional(v.number()),
        summary: v.optional(v.string()),
        pullRequest: v.optional(v.string()),
        evidenceUrl: v.optional(v.string()),
        runId: v.optional(v.id('runs')),
        reviewedAt: v.optional(v.number()),
        reviewNote: v.optional(v.string()),
      }),
    ),
    // The agent working on it, and from which session or run (KOB-14, convex/lib/claims.ts). Kept after it lapses, so
    // the issue can say so.
    claim: v.optional(
      v.object({
        memberId: v.id('members'),
        sessionId: v.optional(v.id('liveSessions')),
        runId: v.optional(v.id('runs')), // claimed by a run (KOB-129); claims from before then name none
        at: v.number(),
      }),
    ),
    dueDate: v.optional(v.string()), // YYYY-MM-DD
    labels: v.array(v.string()),
    rank: v.number(), // order within a status column
    completedAt: v.optional(v.number()),
    // When it entered its status (KOB-129, shared/issueView.ts statusSince), for "In review for 11 days" and the stale
    // digest. scripts/backfill-status-at.ts gave issues from before then the time of their last move.
    statusAt: v.optional(v.number()),
    // Its latest review round and how many blocking findings that round left, for the list (KOB-125, convex/reviews.ts),
    // and how many rounds past the project's limit a person has allowed.
    review: v.optional(
      v.object({ round: v.number(), blocking: v.number(), verdict: v.union(v.literal('approve'), v.literal('changes')) }),
    ),
    extraRounds: v.optional(v.number()),
    // Sub-issues, one level deep (KOB-127, convex/lib/subIssues.ts): the parent, in the same project, and on a parent
    // how many of its children are done, of those not canceled ("3 of 7 done").
    parentId: v.optional(v.id('issues')),
    children: v.optional(v.object({ done: v.number(), total: v.number() })),
    // Ticked items of the "Done when" checklist (KOB-127, shared/checklist.ts), by each item's text, so editing the
    // description keeps the ticks of the items it left alone. `ref` is the pull request or commit that did it.
    ticks: v.optional(v.array(v.object({ text: v.string(), by: v.id('members'), at: v.number(), ref: v.optional(v.string()) }))),
    // The issue this one was closed as a duplicate of, at triage (KOB-126).
    duplicateOf: v.optional(v.id('issues')),
    createdAt: v.optional(v.number()), // imported issues keep their original date
    updatedAt: v.optional(v.number()), // the last line written on its activity; missing on issues nobody has touched since
    revision: v.optional(v.number()), // raised by each activity line, filing and move in its column: Undo keeps an issue changed since (issueBulk.ts)
  })
    .index('by_workspaceId', ['workspaceId'])
    .index('by_projectId_and_status_and_rank', ['projectId', 'status', 'rank'])
    .index('by_workspaceId_and_assigneeId', ['workspaceId', 'assigneeId'])
    .index('by_projectId_and_assigneeId', ['projectId', 'assigneeId'])
    .index('by_projectId_and_number', ['projectId', 'number'])
    .index('by_projectId_and_queueState', ['projectId', 'workQueue.state'])
    .index('by_parentId', ['parentId'])
    .index('by_folderId', ['folderId'])
    .searchIndex('search_title', { searchField: 'title', filterFields: ['workspaceId'] }),

  // A person's saved filters and sort for a project's issues. Private: only its owner reads or changes it.
  issueViews: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    memberId: v.id('members'),
    name: v.string(),
    view: issueViewShape,
  }).index('by_projectId_and_memberId', ['projectId', 'memberId']),

  // Where an issue was before it moved to another project, so its old key (KOB-5) still finds it (KOB-52). A project
  // never gives a number out twice, so an old key names one issue for good.
  issueMoves: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    number: v.number(),
    issueId: v.id('issues'),
    key: v.optional(v.string()), // the key it had there, as it was then (VAL-1), so a later key change there loses nothing
  })
    .index('by_projectId_and_number', ['projectId', 'number'])
    .index('by_issueId', ['issueId']),

  // A key a project used to have (KOB-123). It stays that project's, so VAL-12 written before Vale became VLE still
  // names Vale's issue 12, and no other project can take VAL. Deleting the project for good frees it.
  retiredKeys: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    key: v.string(), // upper case, as project keys are
  })
    .index('by_workspaceId_and_key', ['workspaceId', 'key'])
    .index('by_projectId_and_key', ['projectId', 'key']),

  // Comments and history on an issue, oldest first.
  // Descriptions an issue had before, newest revision last, so an overwrite can be undone.
  issueDescriptions: defineTable({
    issueId: v.id('issues'),
    revision: v.number(),
    description: v.string(),
    authorId: v.id('members'),
  }).index('by_issueId_and_revision', ['issueId', 'revision']),

  issueActivity: defineTable({
    issueId: v.id('issues'),
    // Who did it. A change GitHub made (docs/github.md) has no member, and says so in `github`; one a linked service
    // made (what's true?, docs/whats-true.md) says so in `source`.
    authorId: v.optional(v.id('members')),
    github: v.optional(v.object({ login: v.optional(v.string()), url: v.string() })),
    source: v.optional(v.object({ name: v.string(), url: v.string() })),
    kind: v.union(v.literal('comment'), v.literal('change')),
    body: v.string(), relatedIssueId: v.optional(v.id('issues')),
  }).index('by_issueId', ['issueId']),

  /* Dev mode (docs/devmode.md). A site is an app, website or tool a project builds. Its origins are
     the only pages that may embed the dev mode frame, and pins on it become issues in its folder. */
  sites: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    name: v.string(),
    origins: v.array(v.string()), // exact origins, no wildcards: "https://app.example.com", "http://localhost:3000"
    folderId: v.optional(v.id('folders')), // where pins are filed; its access decides who sees them
    assigneeId: v.optional(v.id('members')), // who new pins go to, often an agent
    priority: v.optional(v.number()), // what new pins start at: 1 urgent to 4 low; missing is none (0)
    createdBy: v.id('members'),
    archived: v.optional(v.boolean()),
  }).index('by_projectId', ['projectId']),

  // A browser that may pin on one site as one member: the dev mode frame holds the token itself.
  siteConnections: defineTable({
    workspaceId: v.id('workspaces'),
    siteId: v.id('sites'),
    memberId: v.id('members'),
    origin: v.string(), // the page it was approved on; calls from any other origin are refused
    tokenHash: v.string(),
    expiresAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
  })
    .index('by_tokenHash', ['tokenHash'])
    .index('by_siteId_and_memberId', ['siteId', 'memberId'])
    // A member's sign-ins on every site, for revoking them when they leave (members.ts endMembership).
    .index('by_memberId', ['memberId']),

  // Where on a site someone pointed. The issue says what is wrong; the pin says where.
  pins: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    siteId: v.id('sites'),
    issueId: v.id('issues'),
    createdBy: v.id('members'),
    origin: v.string(),
    route: v.string(), // the path: "pins on this page" is one index lookup
    url: v.string(), // with the values of secret-looking query keys removed
    target: pinTarget,
    page: pinPage,
    build: v.optional(v.string()), // the commit or version the page says it was built from
    evidence: pinEvidence,
  })
    .index('by_siteId_and_route', ['siteId', 'route'])
    .index('by_issueId', ['issueId']),

  /* Errors the app reports about itself (KOB-39): a browser's error boundary, or an RPC call that failed
     with a server error. One row per fingerprint, counted, and only the newest 1000 rows are kept. Only
     the scrubbed message and the page or function are stored (convex/lib/clientErrors.ts). */
  clientErrors: defineTable({
    workspaceId: v.optional(v.id('workspaces')), // only when the reporter is a member of it
    source: v.union(v.literal('browser'), v.literal('server')),
    fingerprint: v.string(),
    message: v.string(), // cut to 500 characters
    route: v.string(), // the page, with ids as :id, or the function path for a server error
    commit: v.optional(v.string()), // the server's commit, for a server error
    firstSeen: v.number(),
    lastSeen: v.number(),
    count: v.number(),
    digested: v.optional(v.number()), // how much of the count a daily digest has told the owners about
    told: v.optional(v.boolean()), // whether a digest has told all of the count, so it can go first when the table is full
  })
    .index('by_fingerprint', ['fingerprint'])
    .index('by_lastSeen', ['lastSeen'])
    .index('by_told_and_lastSeen', ['told', 'lastSeen'])
    .index('by_workspaceId', ['workspaceId']),

  // The days the error digest has run (convex/clientErrors.ts), so it runs once a day however often the job does.
  errorDigests: defineTable({
    day: v.string(), // YYYY-MM-DD in UTC
    startedAt: v.number(),
    finishedAt: v.optional(v.number()), // set once every workspace with errors has been told
    errors: v.number(), // how many errors it has told owners about; 0 on a day without any
    // The workspaces told today, each once: one with new errors after it was told hears tomorrow. It grows by
    // up to 25 a run (DIGEST_BATCH) while the day's digest is going, and stops when the day is done.
    told: v.array(v.id('workspaces')),
  }).index('by_day', ['day']),

  // The days the stale-issue digest has run (convex/issueAging.ts), so it runs once a day however often the job does.
  staleDigests: defineTable({
    day: v.string(), // YYYY-MM-DD in UTC
    startedAt: v.number(),
    finishedAt: v.optional(v.number()), // set once every workspace has been looked at
    cursor: v.union(v.string(), v.null()), // where the walk through the workspaces has got to
    notices: v.number(), // how many notices it has sent today
  }).index('by_day', ['day']),
  // One review round of an issue's work (KOB-125, convex/reviews.ts): who reviewed it and with which model, the pull
  // request and commit, the verdict, and the findings. A finding that does not block stays open on the issue until a
  // person makes it an issue of its own.
  reviews: defineTable({
    workspaceId: v.id('workspaces'),
    issueId: v.id('issues'),
    round: v.number(),
    reviewer: v.string(),
    model: v.optional(v.string()),
    verdict: v.union(v.literal('approve'), v.literal('changes')),
    pr: v.optional(v.string()),
    commit: v.optional(v.string()),
    findings: v.array(v.object({ text: v.string(), blocking: v.boolean(), issueId: v.optional(v.id('issues')) })),
    by: v.id('members'),
    at: v.number(),
  }).index('by_issueId_and_round', ['issueId', 'round']),

  // Files on an issue, such as a pin's screenshots. Readable by whoever can see the issue.
  issueMedia: defineTable({
    workspaceId: v.id('workspaces'),
    issueId: v.id('issues'),
    storageId: v.id('_storage'),
    createdBy: v.id('members'),
    name: v.string(),
    contentType: v.string(),
    size: v.number(),
    role: v.union(v.literal('page'), v.literal('element')),
  })
    .index('by_issueId', ['issueId'])
    .index('by_storageId', ['storageId']),

  /* GitHub (docs/github.md). An installation of the Atlas GitHub App belongs to one workspace;
     each project picks repositories it can see. Nothing here is a GitHub token: those are
     asked for when needed and never kept. */
  githubInstallations: defineTable({
    workspaceId: v.id('workspaces'),
    installationId: v.number(),
    account: v.string(), // the GitHub user or organisation it is installed on
    accountType: v.string(), // 'User' or 'Organization'
    addedBy: v.id('members'),
    suspended: v.optional(v.boolean()),
  })
    .index('by_installationId', ['installationId'])
    .index('by_workspaceId', ['workspaceId']),

  // A manager's local GitHub connection status. It holds no provider credentials.
  githubConnectionAttempts: defineTable({
    projectId: v.id('projects'),
    memberId: v.id('members'),
    exchange: v.optional(v.string()),
    outcome: v.optional(v.union(v.literal('started'), v.literal('interrupted'), v.literal('connected'))),
    installation: v.optional(v.object({
      id: v.string(),
      interrupted: v.boolean(),
      startedAt: v.number(),
    })),
    changedAt: v.number(),
  })
    .index('by_projectId_and_memberId', ['projectId', 'memberId'])
    .index('by_memberId', ['memberId']),

  // A repository connected to a project. One repository can be connected to several projects.
  githubRepos: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    installationId: v.number(),
    repoId: v.number(),
    fullName: v.string(), // owner/name, kept current from webhooks
    defaultBranch: v.string(),
    private: v.boolean(),
    automation: v.boolean(), // move linked issues when pull requests open and merge
    addedBy: v.id('members'),
  })
    .index('by_repoId', ['repoId'])
    .index('by_projectId', ['projectId'])
    .index('by_installationId', ['installationId']),

  // What a connected repository sends to one of its project's what changed? products, through the GitHub App (KOB-44):
  // its merged pull requests or its pushes. `last` is how the latest one went, for the Releases page.
  releaseFeeds: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    productId: v.string(),
    githubRepoId: v.id('githubRepos'),
    repoId: v.number(),
    mode: v.union(v.literal('pulls'), v.literal('pushes')),
    addedBy: v.id('members'),
    last: v.optional(v.object({ at: v.number(), ok: v.boolean(), message: v.string() })),
  })
    .index('by_repoId', ['repoId'])
    .index('by_projectId_and_productId', ['projectId', 'productId'])
    .index('by_githubRepoId_and_productId', ['githubRepoId', 'productId']),

  // A change on its way from the GitHub App to a what changed? product (KOB-44). Tried again when what changed? could not
  // be reached, and kept once it stops, for Send again.
  releaseFeedQueue: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    feedId: v.id('releaseFeeds'),
    // what changed?'s capture shape, built by releaseFeeds.captureOf from a signed GitHub delivery.
    capture: v.any(),
    state: v.union(v.literal('waiting'), v.literal('stopped')),
    tries: v.number(),
    // When a waiting change is next due to be sent: its try, or its retry, plus time for that try to finish. A try that
    // was lost (its job failed with the server) is sent again by the sweep once this has passed.
    due: v.number(),
    // How many times it went again because its product's token was being replaced (KOB-35), at most RELINKS, and the
    // change to the link it last went again for, so that change counts once however many tries it refused.
    relinks: v.optional(v.number()),
    relinkedFor: v.optional(v.string()),
    // Its latest try. A late job and the sweep's try in its place can both be on their way, and only the latest one's
    // refusal decides what happens next.
    sendId: v.optional(v.id('releaseSends')),
  })
    .index('by_feedId_and_state', ['feedId', 'state'])
    .index('by_state_and_due', ['state', 'due']),

  // A try on its way to what changed? (KOB-35), until what changed? answers it or `until` passes. Unlinking a product
  // does not stop one, so a project is not deleted while it has one. Kept apart from the queue, whose rows go with
  // their feed whatever is still on its way.
  releaseSends: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    until: v.number(),
  })
    .index('by_projectId_and_until', ['projectId', 'until'])
    .index('by_until', ['until']),

  // GitHub changes already accepted for a changelog or a linked product.
  githubReleaseReceipts: defineTable({
    workspaceId: v.id('workspaces'),
    key: v.string(),
  })
    .index('by_workspaceId_and_key', ['workspaceId', 'key'])
    .index('by_workspaceId', ['workspaceId']),

  // Durable attempts at commands sent by a person or agent to a linked provider.
  releaseCommandAttempts: defineTable({
    workspaceId: v.id('workspaces'),
    memberId: v.id('members'),
    operationId: v.string(),
    intent: v.string(),
    reply: v.optional(v.any()),
  })
    .index('by_memberId_and_operationId', ['memberId', 'operationId'])
    .index('by_workspaceId', ['workspaceId']),

  // A pull request in a repository the workspace's GitHub App can see but no project is connected to, naming one of
  // this project's issues (KOB-128). Merging it moves nothing, so the project says so, with Connect. One row per project
  // and repository: the latest such pull request.
  githubStrays: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    installationId: v.number(),
    repoId: v.number(),
    repo: v.string(), // owner/name
    number: v.number(),
    url: v.string(),
    key: v.string(), // the issue it names, as the project calls it now: KOB-44
    at: v.number(),
    // An owner or admin said this repository is not for this project. Later pull requests keep it current but hidden.
    dismissed: v.optional(v.boolean()),
  }).index('by_projectId_and_repoId', ['projectId', 'repoId']),

  // What connecting a repository found (KOB-128): a pull request merged in the 30 days before, saying it finishes an
  // issue here that is still open. Nothing moves until a person accepts it; dismissing it drops it.
  githubProposals: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    issueId: v.id('issues'),
    repoId: v.number(),
    repo: v.string(),
    number: v.number(),
    url: v.string(),
    title: v.string(),
    author: v.optional(v.string()),
    mergedAt: v.number(),
  })
    .index('by_projectId_and_mergedAt', ['projectId', 'mergedAt'])
    .index('by_issueId_and_repoId_and_number', ['issueId', 'repoId', 'number']),

  // A pull request, commit or imported GitHub issue linked to an Atlas issue.
  githubLinks: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    issueId: v.id('issues'),
    repoId: v.number(),
    repo: v.string(), // owner/name when linked
    kind: v.union(v.literal('pull'), v.literal('commit'), v.literal('issue')),
    number: v.optional(v.number()), // pull requests and issues
    importSource: v.optional(v.string()), // opaque source project of an imported issue
    sha: v.optional(v.string()), // commits
    title: v.string(),
    url: v.string(),
    author: v.optional(v.string()),
    state: v.optional(v.union(v.literal('open'), v.literal('draft'), v.literal('closed'), v.literal('merged'))),
    branch: v.optional(v.string()),
    headSha: v.optional(v.string()),
    checks: v.optional(v.union(v.literal('pending'), v.literal('success'), v.literal('failure'))),
    mergedAt: v.optional(v.number()),
    // Pull requests: whether it says it finishes the issue (branch, start of title, "Fixes …"). Unset on
    // links made before KOB-70, which all did.
    closes: v.optional(v.boolean()),
    at: v.number(), // when it last changed on GitHub
  })
    .index('by_issueId', ['issueId'])
    .index('by_issueId_and_repoId', ['issueId', 'repoId'])
    .index('by_repoId_and_kind_and_number', ['repoId', 'kind', 'number'])
    .index('by_repoId_and_sha', ['repoId', 'sha'])
    .index('by_projectId_and_repoId_and_mergedAt', ['projectId', 'repoId', 'mergedAt']),
  // Webhook deliveries already handled, so a redelivery does nothing. Kept a week.
  /* what's true? (docs/whats-true.md). The product a project's docs are kept true in: at most one per project, in its
     own table so a project sent to a browser never carries its token. */
  whatsTrueLinks: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    origin: v.string(),
    productId: v.string(),
    // The product's token, sealed to the project (lib/whatsTrue.ts). It never leaves the server.
    credential: v.string(),
    // There when KRNL OS made the product and token itself (Enable docs): the token's id and the what's true?
    // workspace it is in, which revoking it needs. A link made by hand has neither.
    tokenId: v.optional(v.string()),
    remoteWorkspaceId: v.optional(v.string()),
    name: v.string(),
    slug: v.string(),
    // Who linked it. Issues what's true? opens are filed as theirs while they may file issues here.
    enabledBy: v.id('members'),
  })
    .index('by_projectId', ['projectId'])
    .index('by_workspaceId', ['workspaceId']),
  // Each event what's true? sent and what it came to, so a repeat is answered the same and acted on once. A close
  // finds the issue its record opened here.
  whatsTrueEvents: defineTable({
    projectId: v.id('projects'),
    eventId: v.string(),
    issueId: v.optional(v.id('issues')),
    result: v.any(),
    at: v.number(),
  }).index('by_projectId_and_eventId', ['projectId', 'eventId']),

  githubDeliveries: defineTable({ deliveryId: v.string(), at: v.number() })
    .index('by_deliveryId', ['deliveryId'])
    .index('by_at', ['at']),

  // A project's changelog: one entry per published release of a connected repository.
  changelogEntries: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.id('projects'),
    repoId: v.number(),
    repo: v.string(),
    releaseId: v.number(),
    tag: v.string(),
    name: v.string(),
    notes: v.string(), // markdown, as written on GitHub
    url: v.string(),
    author: v.optional(v.string()),
    prerelease: v.boolean(),
    publishedAt: v.number(),
    issueIds: v.array(v.id('issues')), // finished by pull requests merged since the release before
  })
    .index('by_projectId_and_publishedAt', ['projectId', 'publishedAt'])
    .index('by_projectId_and_repoId_and_publishedAt', ['projectId', 'repoId', 'publishedAt'])
    .index('by_releaseId', ['releaseId']),

  docs: defineTable({
    databaseRowId: v.optional(v.id('databaseRows')),
    databaseTemplateId: v.optional(v.id('databaseTemplates')),
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    parentId: v.optional(v.id('docs')),
    folderId: v.optional(v.id('folders')), // top pages only: a child page is wherever its parent is
    title: v.string(),
    icon: v.optional(v.string()),
    // The live document is in the prosemirror-sync component, keyed by this
    // doc's id. This is its Markdown, refreshed after each snapshot, for search,
    // export and agents.
    markdown: v.string(),
    // The distinct words past the start the search index covers, for a page longer than that.
    searchTail: v.optional(v.string()),
    createdBy: v.id('members'),
    updatedBy: v.id('members'),
    updatedAt: v.number(),
    archived: v.boolean(),
    // The archived page this one was archived with: restoring that page restores this one.
    archivedWith: v.optional(v.id('docs')),
    docType: v.optional(
      v.union(
        v.literal('note'),
        v.literal('brief'),
        v.literal('decision'),
        v.literal('procedure'),
        v.literal('reference'),
      ),
    ),
    status: v.optional(
      v.union(v.literal('draft'), v.literal('in_review'), v.literal('approved'), v.literal('superseded')),
    ),
    tags: v.optional(v.array(v.string())),
    sourceUrl: v.optional(v.string()),
    sourceId: v.optional(v.string()),
    sourceHash: v.optional(v.string()),
    // The import baseline is separate from the current live revision: a repeated
    // source must never silently bless a person's later edits for replacement.
    sourceRevision: v.optional(v.number()),
    sourceBaseVersion: v.optional(v.number()),
    restoreProvenance: v.optional(
      v.object({
        documentId: v.string(),
        workspaceId: v.optional(v.string()),
        sourceId: v.optional(v.string()),
        sourceHash: v.optional(v.string()),
        restoredAt: v.number(),
      }),
    ),
    reviewedAt: v.optional(v.number()),
    reviewedBy: v.optional(v.id('members')),
    reviewDueAt: v.optional(v.number()),
    supersededBy: v.optional(v.id('docs')),
    revision: v.optional(v.number()),
    // Advances on every saved change to the details (type, tags, review, source, successor, status).
    metadataVersion: v.optional(v.number()),
    revisionMaintenanceAt: v.optional(v.number()),
    blocks: v.optional(v.any()),
    // The page's typeface for everyone who reads it; unset is Atlas's default.
    font: v.optional(v.union(v.literal('sans'), v.literal('serif'))),
  })
    .index('by_workspaceId', ['workspaceId'])
    .index('by_workspaceId_and_title', ['workspaceId', 'title'])
    .index('by_workspaceId_and_sourceId', ['workspaceId', 'sourceId'])
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId'])
    .index('by_folderId', ['folderId'])
    .index('by_parentId', ['parentId'])
    .searchIndex('search_markdown', { searchField: 'markdown', filterFields: ['workspaceId'] })
    .searchIndex('search_tail', { searchField: 'searchTail', filterFields: ['workspaceId'] })
    .searchIndex('search_title', { searchField: 'title', filterFields: ['workspaceId'] }),

  // A person's typing stored as steps but not yet recorded in its page row and history (prosemirror.ts settleEdits).
  docEdits: defineTable({
    docId: v.id('docs'),
    workspaceId: v.id('workspaces'),
    memberId: v.id('members'),
    // The live version before this typing began.
    fromVersion: v.number(),
  }).index('by_docId', ['docId']),

  mcpClients: defineTable({
    clientId: v.string(),
    name: v.string(),
    redirectUris: v.array(v.string()),
    createdAt: v.number(),
  }).index('by_clientId', ['clientId']),
  mcpGrants: defineTable({
    clientId: v.string(),
    userId: v.id('users'),
    memberId: v.id('members'),
    workspaceId: v.id('workspaces'),
    scope: v.union(v.literal('read'), v.literal('write')),
    resource: v.string(),
    createdAt: v.number(),
    revokedAt: v.optional(v.number()),
    // Approved as an agent: the connection speaks as this agent, with an invited key made for it.
    agentKeyId: v.optional(v.id('apiKeys')),
    agentName: v.optional(v.string()),
  })
    .index('by_userId', ['userId'])
    // Everything a workspace has granted, for deleting it (lib/purge.ts).
    .index('by_workspaceId', ['workspaceId'])
    // Whether anyone has approved a client, for letting an unapproved registration lapse (mcpOAuth.ts).
    .index('by_clientId', ['clientId']),
  mcpCodes: defineTable({
    codeHash: v.string(),
    grantId: v.id('mcpGrants'),
    clientId: v.string(),
    redirectUri: v.string(),
    resource: v.string(),
    challenge: v.string(),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
  })
    .index('by_codeHash', ['codeHash'])
    .index('by_grantId', ['grantId']),
  mcpTokens: defineTable({
    tokenHash: v.string(),
    grantId: v.id('mcpGrants'),
    kind: v.union(v.literal('access'), v.literal('refresh')),
    expiresAt: v.number(),
    usedAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    family: v.string(),
  })
    .index('by_tokenHash', ['tokenHash'])
    .index('by_family', ['family'])
    .index('by_grantId', ['grantId']),
  // Sign-in codes for what changed? (convex/sso.ts). Each lives 60 seconds and is deleted when it is used.
  // Only the hash of the code is kept: the code itself goes to the other app and nowhere else.
  // When each sign-in session started (KOB-17): deleting a workspace or an account asks for one in the last 10
  // minutes. `sid` is the WorkOS session, which a refresh keeps and a new sign-in replaces (server/session.ts).
  signIns: defineTable({ sid: v.string(), at: v.number() }).index('by_sid', ['sid']).index('by_at', ['at']),

  ssoCodes: defineTable({
    codeHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    challenge: v.string(),
    nonce: v.string(),
    // The WorkOS user and session this code vouches for, and what the ID token will say of them.
    sub: v.string(),
    email: v.string(),
    name: v.string(),
    emailVerified: v.boolean(),
    sid: v.string(),
    expiresAt: v.number(),
  }).index('by_codeHash', ['codeHash']),
  // Which app each WorkOS session was handed to (KOB-134): only that app may ask whether it is live, or end it.
  // `at` is when it last changed hands or was asked about; a row is swept 30 days after that, and goes when the
  // session is ended.
  ssoSessions: defineTable({ sid: v.string(), clientId: v.string(), at: v.number() })
    .index('by_sid_client', ['sid', 'clientId'])
    .index('by_at', ['at']),

  docRevisions: defineTable({
    docId: v.id('docs'),
    workspaceId: v.id('workspaces'),
    revision: v.number(),
    // New rows keep exact blocks; Markdown is derived on reads. Legacy rows
    // may contain Markdown alone or both representations.
    markdown: v.optional(v.string()),
    blocks: v.optional(v.any()),
    createdBy: v.id('members'),
    createdAt: v.number(),
    kind: v.optional(v.union(v.literal('created'), v.literal('edit'), v.literal('restore'), v.literal('status'))),
    restoredFrom: v.optional(v.number()),
    protected: v.optional(v.boolean()),
    // A continuous editing session is kept as one snapshot: its latest state.
    updatedAt: v.optional(v.number()),
    reason: v.optional(v.string()),
  })
    .index('by_docId_and_revision', ['docId', 'revision'])
    .index('by_docId_and_createdAt', ['docId', 'createdAt']),

  docLinks: defineTable({
    workspaceId: v.id('workspaces'),
    fromId: v.id('docs'),
    toId: v.id('docs'),
  })
    .index('by_fromId', ['fromId'])
    .index('by_toId', ['toId']),

  docMedia: defineTable({
    workspaceId: v.id('workspaces'),
    docId: v.id('docs'),
    storageId: v.id('_storage'),
    createdBy: v.id('members'),
    name: v.string(),
    contentType: v.string(),
    size: v.number(),
    // Taken off the page, but an older revision still shows it, so it stays readable (detachFile).
    removedAt: v.optional(v.number()),
    // A transferred claim still reads through the purged page's access scope.
    retainedPlace: v.optional(v.object({ projectId: v.optional(v.id('projects')), folderId: v.optional(v.union(v.id('folders'), v.literal('unresolved'))), restrictedTo: v.optional(v.array(v.id('members'))) })),
  })
    .index('by_docId', ['docId'])
    .index('by_storageId', ['storageId'])
    .index('by_workspaceId', ['workspaceId'])
    .index('by_retained_project', ['workspaceId', 'retainedPlace.projectId'])
    .index('by_retained_folder', ['workspaceId', 'retainedPlace.folderId']),

  /* A board is a snapshot plus the operations since. Every edit is an op (the
     canvas engine's own: createCard, patchComponent, …), appended here and
     played into every open copy of the board; the snapshot is refreshed by an
     editor once its own ops have all come back, so a reload replays only what
     came after it. */
  boards: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    folderId: v.optional(v.id('folders')),
    name: v.string(),
    theme: v.string(),
    board: v.string(), // the canvas engine's board.json, as of snapshotAt
    snapshotAt: v.number(), // _creationTime of the last op folded into `board`
    createdBy: v.id('members'),
    updatedBy: v.id('members'),
    updatedAt: v.number(),
    archived: v.boolean(),
  })
    .index('by_workspaceId', ['workspaceId'])
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId'])
    .index('by_workspaceId_and_projectId_and_archived', ['workspaceId', 'projectId', 'archived'])
    .index('by_folderId', ['folderId']).index('by_workspaceId_and_archived', ['workspaceId', 'archived']),

  boardOps: defineTable({
    boardId: v.id('boards'),
    hid: v.string(), // the client's id for the op, so it can skip its own echo
    by: v.id('members'),
    label: v.string(),
    op: v.string(), // JSON
    inv: v.string(), // JSON, the inverse, for undo
  })
    .index('by_boardId', ['boardId'])
    .index('by_boardId_and_hid', ['boardId', 'hid']), // a resent op is recognised, not applied twice

  /* Comments on a board's cards (KOB-107). A thread starts with a comment naming its card (its id inside
     board.json); a reply names the comment that starts its thread. Resolving is kept on that first comment. */
  boardComments: defineTable({
    workspaceId: v.id('workspaces'),
    boardId: v.id('boards'),
    cardId: v.string(),
    threadId: v.optional(v.id('boardComments')),
    body: v.string(),
    by: v.id('members'),
    resolvedAt: v.optional(v.number()),
    resolvedBy: v.optional(v.id('members')),
  })
    .index('by_boardId', ['boardId'])
    .index('by_threadId', ['threadId']),

  boardMedia: defineTable({
    boardId: v.id('boards'),
    name: v.string(), // content hash + extension, as the engine names it
    storageId: v.id('_storage'),
  })
    .index('by_boardId_and_name', ['boardId', 'name'])
    .index('by_storageId', ['storageId']),

  // What each agent is doing right now. High churn, so it lives apart from members.
  agentStatus: defineTable({
    memberId: v.id('members'),
    workspaceId: v.id('workspaces'),
    doing: v.string(),
    device: v.optional(v.string()),
    runner: v.boolean(), // a runner on a device can start this agent on request
    lastSeen: v.number(),
    // Its last call that named no session and came from no run (KOB-129): what a claim made that way lapses on, so the
    // agent's other sessions do not keep it alive (convex/lib/claims.ts).
    aloneAt: v.optional(v.number()),
    kit: v.optional(v.string()), // the agent kit version the device's runner reports
    platform: v.optional(v.string()), // the runner's process.platform: win32, darwin, linux
    // Whether the runner has a projects folder for edit runs (KOB-11). Without one every run works in an empty
    // folder of its own. Absent from runners older than that.
    projects: v.optional(v.boolean()),
    updateRequestedAt: v.optional(v.number()), // a copy of apiKeys.updateRequestedAt, for the Agents page
  })
    .index('by_memberId', ['memberId'])
    .index('by_workspaceId', ['workspaceId']),

  runs: defineTable({
    workspaceId: v.id('workspaces'),
    agentId: v.id('members'),
    requestedBy: v.id('members'),
    afterRunId: v.optional(v.id('runs')), // waits for this run to end (a follow-up in the same conversation)
    // Its place among its agent's runs (KOB-52): one waits only for one before it, and a follow-up comes after the run
    // it follows. Servers' clocks differ, so creation times alone could have two runs each wait for the other.
    order: v.optional(v.number()),
    starterId: v.optional(v.id('members')), // quota starter: the requesting human or requesting agent's device owner
    requesterOwnerId: v.optional(v.id('members')), // requesting agent's device owner, fixed when queued
    accountableStarterIds: v.optional(v.array(v.id('members'))), // all people behind the request, including its device owner and narrowing
    deviceKeyId: v.optional(v.id('apiKeys')),
    requeuedAt: v.optional(v.number()), // identifies the queue check for a claim that was never started
    prompt: v.string(), // the request: what was asked, and where; handed to the agent fenced as data (runs.ts promptFor)
    // The fixed words in front of the request: who the agent is, who asked, how to report. Absent on runs queued
    // before requests were fenced, whose prompt starts with them.
    preamble: v.optional(v.string()),
    // The named agent's standing instructions as they were when the run was asked for, and who wrote them
    // (KOB-130). promptFor puts them among the rules only when the device owner wrote them.
    instructions: v.optional(v.string()),
    instructionsBy: v.optional(v.id('members')),
    projectId: v.optional(v.id('projects')),
    issueId: v.optional(v.id('issues')),
    channelId: v.optional(v.id('channels')),
    cwd: v.optional(v.string()),
    // Hand-offs between agents (runs.ts, chainFor): the run whose agent started this one, how many
    // agents deep the chain is (0 or absent: a person started it), and the thread it belongs to.
    parentRunId: v.optional(v.id('runs')),
    depth: v.optional(v.number()),
    threadId: v.optional(v.id('messages')),
    threadQuotaId: v.optional(v.id('messages')), // the inherited quota when a hand-off reports elsewhere
    // The run a person (or a long-lived agent session) started the chain with: this run's own id
    // when it started one. Absent on runs from before chains were counted.
    chainRootId: v.optional(v.id('runs')),
    // For a run an agent started: the device key the agent was on, whose daily cap it counts against.
    requesterKeyId: v.optional(v.id('apiKeys')),
    // The agent session this run continues (lib/sessions.ts): the conversation and audience it is
    // filed under, and the CLI session the runner resumes, when one matched at summon.
    conversation: v.optional(v.string()),
    audience: v.optional(v.string()),
    // The CLI session it continues: a conversation's (lib/sessions.ts), with the folder it was made in, or an
    // interactive session that has ended (KOB-15), whose folder the runner reads from the CLI's own files.
    resume: v.optional(v.object({ sessionId: v.string(), cwd: v.optional(v.string()), live: v.optional(v.id('liveSessions')) })),
    actedAt: v.optional(v.number()), // when the run's token first changed something in Atlas
    // How far the run reaches on its device, fixed when it is claimed (lib/runPolicy.ts runLevelOf).
    level: v.optional(runLevel),
    status: runStatus,
    device: v.optional(v.string()),
    claimedBy: v.optional(v.string()), // the runner instance that won it
    startedAt: v.optional(v.number()),
    heartbeatAt: v.optional(v.number()), // the runner's last word about it (claim, output or heartbeat); silent for 30 minutes, its token stops working
    tokenHash: v.optional(v.string()), // sha-256 of the run's own token, handed to its process instead of the device key
    releaseHash: v.optional(v.string()), // sha-256 of the secret only the runner holds: its last report lets go of the run
    claimNonceHash: v.optional(v.string()), // sha-256 of the nonce the runner sent with its claim: the same nonce, sent again, gets the same win back (agentApi.ts run_claim)
    unstarted: v.optional(v.boolean()), // the claim nonce can still recover a lost answer
    // A missing value is a legacy claim whose process may have started. Only pending claims can be swept.
    launchState: v.optional(v.union(v.literal('pending'), v.literal('authorized'))),
    outstandingHold: v.optional(v.boolean()), // an index key derived from the run in the engine, including legacy rows
    retained: v.optional(v.boolean()), // the runner could not verify cleanup; only the owner can release it
    releasedAt: v.optional(v.number()), // when it was let go of (by its runner once all it started is gone, or by the device owner); until then it narrows its device
    heldOn: v.optional(v.id('apiKeys')), // foreign runs only: the device it holds, from its claim until it is let go of (lib/access.ts heldRuns)
    foreignHold: v.optional(v.boolean()), // stored at claim: indexes every new foreign hold, even if its quota starter owns the target
    waiting: v.optional(v.string()), // why a queued run is not handed to its device yet
    endedAt: v.optional(v.number()),
    exit: v.optional(v.number()),
    tail: v.optional(v.string()),
    expiresAt: v.number(),
  })
    .index('by_workspaceId_and_status', ['workspaceId', 'status'])
    // A runner asks only for its own device's cancelled runs.
    .index('by_workspaceId_and_status_and_device', ['workspaceId', 'status', 'device'])
    .index('by_agentId_and_status', ['agentId', 'status'])
    // The runs of an agent that hold its device, whichever key they were claimed with (agents.ts holdsRun).
    .index('by_agentId_and_outstandingHold', ['agentId', 'outstandingHold'])
    .index('by_deviceKeyId_and_starterId', ['deviceKeyId', 'starterId'])
    // The runs a device is held to (lib/access.ts heldRuns): marked from their claim, and running ones
    // claimed before the mark existed.
    .index('by_heldOn', ['heldOn'])
    .index('by_heldOn_and_outstandingHold_and_deviceKeyId', ['heldOn', 'outstandingHold', 'deviceKeyId'])
    .index('by_deviceKeyId_and_outstandingHold', ['deviceKeyId', 'outstandingHold'])
    .index('by_workspaceId_and_outstandingHold', ['workspaceId', 'outstandingHold'])
    .index('by_heldOn_and_foreignHold', ['heldOn', 'foreignHold'])
    .index('by_heldOn_and_starterId', ['heldOn', 'starterId'])
    .index('by_deviceKeyId_and_status', ['deviceKeyId', 'status'])
    .index('by_deviceKeyId_and_status_and_starterId', ['deviceKeyId', 'status', 'starterId'])
    .index('by_deviceKeyId_and_status_and_starterId_and_heartbeatAt', [
      'deviceKeyId',
      'status',
      'starterId',
      'heartbeatAt',
    ])
    .index('by_tokenHash', ['tokenHash'])
    .index('by_issueId', ['issueId'])
    .index('by_issueId_and_agentId_and_status_and_order', ['issueId', 'agentId', 'status', 'order'])
    .index('by_threadId', ['threadId'])
    .index('by_threadQuotaId', ['threadQuotaId'])
    .index('by_threadId_and_agentId_and_status', ['threadId', 'agentId', 'status'])
    .index('by_channelId_and_agentId_and_status_and_threadId', ['channelId', 'agentId', 'status', 'threadId'])
    .index('by_chainRootId', ['chainRootId'])
    .index('by_requesterKeyId', ['requesterKeyId'])
    // The runs of one channel and of one project, for deleting them (lib/purge.ts).
    .index('by_channelId', ['channelId'])
    .index('by_projectId', ['projectId']),

  /* A conversation an agent keeps across runs: a follow-up @mention in the same thread (or about the
     same issue) resumes its CLI session on the device, with its memory, instead of starting fresh.
     Only for exactly the same audience: the same accountable people and the same folder, on the same
     device with the same owner (lib/sessions.ts). */
  /* The issues a run given several at once is about, besides the first (runs.issueId), so a mention or another
     batch on any of them joins that run or waits for it, as one on its first issue does (KOB-52). */
  runIssues: defineTable({
    workspaceId: v.id('workspaces'),
    runId: v.id('runs'),
    agentId: v.id('members'),
    issueId: v.id('issues'),
    runOrder: v.number(), // the run's order, so a run reads only rows of runs before it
  })
    .index('by_issueId_and_agentId_and_runOrder', ['issueId', 'agentId', 'runOrder'])
    .index('by_runId', ['runId']),

  agentSessions: defineTable({
    workspaceId: v.id('workspaces'),
    agentId: v.id('members'),
    deviceKeyId: v.id('apiKeys'),
    ownerId: v.id('members'), // the device's owner when the session was last used
    conversation: v.string(), // "thread:<root message id>" or "issue:<issue id>"
    audience: v.string(), // the run's accountable people, sorted, and the folder the conversation is in
    sessionId: v.string(), // the CLI's own session id (claude --session-id, codex's thread id)
    cwd: v.string(), // where it ran: both CLIs keep sessions per working directory
    lastRunAt: v.number(),
    turns: v.number(),
  }).index('by_agentId_and_conversation_and_audience', ['agentId', 'conversation', 'audience']),

  // An interactive Claude Code or Codex session on a device, under its device agent (KOB-13). Sessions share the
  // agent's member, so everything kept by member still works; a session only keeps two sessions on one key apart,
  // in claims and inboxes. It is for coordination, not security: every session on a device holds the same key.
  liveSessions: defineTable({
    workspaceId: v.id('workspaces'),
    agentId: v.id('members'), // the device agent, e.g. claude-code@rog
    keyId: v.id('apiKeys'),
    ownerId: v.id('members'), // who made the key: the only person shown the session
    cli: v.union(v.literal('claude'), v.literal('codex')),
    cliSessionId: v.string(), // the CLI's own id: Claude Code's session UUID, Codex's thread id
    handle: v.string(), // 4 to 8 characters of that id, unique among the agent's sessions: claude-code@rog#7f3a
    cwd: v.optional(v.string()), // the folder's name only, never its path
    startedAt: v.number(),
    lastSeenAt: v.number(),
    endedAt: v.optional(v.number()),
    // The issue it last claimed: shown on the Agents page while its claim is still this session's (KOB-15).
    issueId: v.optional(v.id('issues')),
  })
    .index('by_agentId_and_cliSessionId', ['agentId', 'cliSessionId'])
    .index('by_agentId_and_handle', ['agentId', 'handle'])
    .index('by_ownerId_and_lastSeenAt', ['ownerId', 'lastSeenAt']),

  /* Keys for agents outside the browser: the MCP server and the runner on a
     device. A key is not an agent. Whoever holds it checks in under a name
     ("claude-code@macbook"), and that name becomes an agent member of the
     workspace, with the access the key carries. */
  apiKeys: defineTable({
    workspaceId: v.id('workspaces'),
    label: v.string(), // "MacBook", "rog"
    tokenHash: v.string(), // sha-256 hex; the key itself is shown once
    hint: v.string(), // last four characters
    perms, // what agents checking in with this key may do
    createdBy: v.id('members'),
    lastUsedAt: v.optional(v.number()),
    revoked: v.boolean(),
    runSettings: v.optional(runSettings), // absent means owner only, with a default of 20
    // Someone pressed Update for this device. Here because the runner's live query already reads
    // its key, so the press reaches it at no extra cost (agentLive.runnerWatch).
    updateRequestedAt: v.optional(v.number()),
    // An agent invited from outside (a hosted bot), not one of the owner's own devices: it
    // never reads the owner's private history.
    invited: v.optional(v.boolean()),
    // A workspace API key (KOB-144): an owner made it in Settings for one agent, limited to these projects, read or
    // write, until expiresAt (a year at most). It has no device, so its agent decides nothing an owner decides, runs
    // no work and reads no one's history. Device keys have none.
    scope: v.optional(
      v.object({
        projects: v.array(v.id('projects')),
        level: v.union(v.literal('read'), v.literal('write')),
        expiresAt: v.number(),
      }),
    ),
  })
    .index('by_tokenHash', ['tokenHash'])
    .index('by_workspaceId', ['workspaceId'])
    .index('by_workspaceId_and_revoked', ['workspaceId', 'revoked']),

  // One receipt per person and device, regardless of how often a run is refused.
  runRefusals: defineTable({
    workspaceId: v.id('workspaces'),
    deviceKeyId: v.id('apiKeys'),
    starterId: v.id('members'),
    notifiedAt: v.number(),
  }).index('by_deviceKeyId_and_starterId', ['deviceKeyId', 'starterId']),

  /* Connecting a device: Atlas shows a one-time code inside a single setup
     command; the device trades it for its key. Only hashes are stored. */
  pairings: defineTable({
    workspaceId: v.id('workspaces'),
    label: v.string(),
    perms,
    codeHash: v.string(),
    expiresAt: v.number(),
    createdBy: v.id('members'),
    keyId: v.optional(v.id('apiKeys')), // set once redeemed
    invited: v.optional(v.boolean()), // an invited agent rather than one of the owner's devices
    device: v.optional(v.string()),
    found: v.optional(v.array(v.object({ name: v.string(), ready: v.boolean(), note: v.optional(v.string()) }))),
  })
    .index('by_codeHash', ['codeHash'])
    // A device key's pairing says which device it is, for what names it may make (agentApi.ts, assertMayName).
    .index('by_keyId', ['keyId'])
    // The pairings of one workspace, for deleting it (lib/purge.ts).
    .index('by_workspaceId', ['workspaceId']),

  // The inbox: things a member should look at, each one actionable.
  // How people want agents to work in a workspace (no project) or in one project (KOB-124, convex/workingRules.ts).
  // People write them; agents get them on check-in and claim.
  workingRules: defineTable({
    workspaceId: v.id('workspaces'),
    projectId: v.optional(v.id('projects')),
    text: v.string(),
    revision: v.number(),
    updatedBy: v.id('members'),
    updatedAt: v.number(),
    // A project's limit on review rounds, and which findings block (KOB-125, convex/reviews.ts). Unset: the defaults.
    review: v.optional(v.object({ maxRounds: v.number(), blocking: v.array(v.string()) })),
  })
    .index('by_workspaceId_and_projectId', ['workspaceId', 'projectId'])
    .index('by_projectId', ['projectId']),

  notifications: defineTable({
    workspaceId: v.id('workspaces'),
    recipientId: v.id('members'),
    kind: v.union(
      v.literal('mention'),
      v.literal('reply'),
      v.literal('question'),
      v.literal('assigned'),
      v.literal('comment'),
      v.literal('run'),
      // Someone filled in a public form. Before this kind, these were 'comment' (shared/inbox.ts, formOf).
      v.literal('form_response'),
      // The daily digest of errors the app hit, for a workspace's owners (convex/clientErrors.ts, KOB-39).
      v.literal('errors'),
      // A workspace's deletion was asked for, cancelled or carried out (KOB-17), for its owners.
      v.literal('workspace'),
      // The working rules an agent session works under changed (KOB-124): one for each live session.
      v.literal('rules'),
      // The daily digest of a project's issues that have gone stale (convex/issueAging.ts, KOB-129), for the owners.
      v.literal('stale'),
    ),
    actorId: v.optional(v.id('members')),
    title: v.string(),
    preview: v.optional(v.string()),
    messageId: v.optional(v.id('messages')),
    issueId: v.optional(v.id('issues')),
    // A notice about several issues at once (KOB-52) names up to ten; the inbox shows it only while all are in sight.
    issueIds: v.optional(v.array(v.id('issues'))),
    docId: v.optional(v.id('docs')),
    // The block of the page a mention is in (KOB-60): the page opens there.
    blockId: v.optional(v.string()),
    runId: v.optional(v.id('runs')),
    // For an agent: the one session it is for (lib/sessionRoute.ts). Without one, every session of the agent sees it.
    sessionId: v.optional(v.id('liveSessions')),
    channelId: v.optional(v.id('channels')),
    // A comment on a board's card (KOB-156): the item opens the board at that card's comments.
    boardId: v.optional(v.id('boards')),
    cardId: v.optional(v.string()),
    boardCommentId: v.optional(v.id('boardComments')),
    readAt: v.optional(v.number()),
    doneAt: v.optional(v.number()),
    // Snoozed: hidden from the list and the badge until this time (convex/inbox.ts). The row belongs to
    // one recipient, so a snooze is that person's alone.
    snoozedUntil: v.optional(v.number()),
    // When the item last came back from a snooze: the scheduled wake clears snoozedUntil and keeps the time here.
    returnedAt: v.optional(v.number()),
  })
    .index('by_recipientId_and_doneAt', ['recipientId', 'doneAt'])
    .index('by_recipientId_and_sessionId_and_doneAt', ['recipientId', 'sessionId', 'doneAt'])
    // One index for each thing an item points at, so deleting it finds the items about it (lib/purge.ts).
    .index('by_messageId', ['messageId'])
    .index('by_issueId', ['issueId'])
    .index('by_docId', ['docId'])
    .index('by_runId', ['runId'])
    .index('by_channelId', ['channelId'])
    .index('by_boardId', ['boardId'])
    .index('by_boardCommentId', ['boardCommentId']),
  /* History: a user's own chat transcripts from Claude Code, Codex and the like,
     imported by the local CLI. Private to `userId`: no member of any workspace
     ever reads these, and nothing here is shared. */
  historySessions: defineTable({
    userId: v.id('users'),
    source: v.string(), // 'claude' | 'codex'
    sourceId: v.string(), // the tool's own session id
    title: v.string(),
    project: v.string(), // last folder of cwd
    cwd: v.optional(v.string()),
    branch: v.optional(v.string()),
    startedAt: v.number(),
    endedAt: v.number(),
    messageCount: v.number(), // also the next seq the server expects
    // A helper thread (subagent, `codex exec`) rather than a conversation you had: kept, tagged, tied to its parent's sourceId.
    automated: v.optional(v.boolean()),
    parent: v.optional(v.string()),
    // Labels, written by the user's own Claude and judged by Jev (see atlas-history-label.mjs). Without Jev, Claude
    // answers kind and outcome too, with no confidence.
    summary: v.optional(v.string()),
    heading: v.optional(v.string()), // a short name from the writer, shown instead of the first message
    clusteredAt: v.optional(v.number()), // when the project's topics were last grouped
    topic: v.optional(v.string()),
    kind: v.optional(v.string()),
    outcome: v.optional(v.string()),
    conf: v.optional(v.object({ kind: v.number(), outcome: v.number(), topic: v.number() })),
    flagged: v.optional(v.boolean()), // a label Jev was unsure of
    labelledBy: v.optional(v.union(v.literal('claude'), v.literal('jev'))), // who answered kind and outcome
    writtenAt: v.optional(v.number()),
    labeledCount: v.optional(v.number()), // messageCount when the summary was written
    judgedAt: v.optional(v.number()),
    searchText: v.optional(v.string()), // title, summary and labels, for search
  })
    .searchIndex('search_labels', {
      searchField: 'searchText',
      filterFields: ['userId', 'project', 'kind', 'outcome', 'topic'],
    })
    .index('by_userId_and_source_and_sourceId', ['userId', 'source', 'sourceId'])
    .index('by_userId_and_endedAt', ['userId', 'endedAt'])
    .index('by_userId_and_parent', ['userId', 'parent'])
    .index('by_userId_and_project_and_endedAt', ['userId', 'project', 'endedAt']),

  /* One slim row per conversation (not helper threads), kept in step with historySessions
     by syncNode. The map and the filters read these instead of the full session documents. */
  historyNodes: defineTable({
    userId: v.id('users'),
    sessionId: v.id('historySessions'),
    title: v.string(),
    project: v.string(),
    source: v.string(),
    topic: v.optional(v.string()),
    kind: v.optional(v.string()),
    outcome: v.optional(v.string()),
    flagged: v.optional(v.boolean()),
    endedAt: v.number(),
    messages: v.number(),
  })
    .index('by_sessionId', ['sessionId'])
    .index('by_userId_and_endedAt', ['userId', 'endedAt']),

  historyMessages: defineTable({
    userId: v.id('users'),
    sessionId: v.id('historySessions'),
    seq: v.number(),
    role: v.union(v.literal('user'), v.literal('assistant')),
    at: v.number(),
    text: v.string(),
    project: v.string(),
    source: v.string(),
  })
    .index('by_sessionId_and_seq', ['sessionId', 'seq'])
    .searchIndex('search_text', { searchField: 'text', filterFields: ['userId', 'project', 'source'] }),

  // What a session decided, and what it left open: each points at the message it came from.
  historyItems: defineTable({
    userId: v.id('users'),
    sessionId: v.id('historySessions'),
    type: v.union(v.literal('decision'), v.literal('open')),
    seq: v.number(),
    text: v.string(),
    project: v.string(),
    topic: v.optional(v.string()),
    at: v.number(),
    conf: v.optional(v.number()), // Jev: a real decision / still open, 0..1
    state: v.optional(v.union(v.literal('superseded'), v.literal('resolved'))),
    flagged: v.optional(v.boolean()),
  })
    .index('by_sessionId', ['sessionId'])
    .index('by_userId_and_project_and_at', ['userId', 'project', 'at'])
    .searchIndex('search_items', { searchField: 'text', filterFields: ['userId', 'type', 'project'] }),

  /* A record that something was deleted for good (lib/purge.ts): ids and counts only, never a name,
     a title or any content. One row for each purge, written as it starts and finished with its last
     batch. `by` is whoever asked, and absent when the service started the purge itself. A purge
     inside a workspace carries `workspaceId`, so its row goes when the workspace does; the row for
     a workspace or an account has none, and stays. `rows` counts the app's rows removed, `files` the
     stored files, and `bytes` their size. */
  deletions: defineTable({
    kind: deletionKind,
    rootId: v.string(),
    workspaceId: v.optional(v.id('workspaces')),
    by: v.optional(v.union(v.id('members'), v.id('users'))),
    startedAt: v.number(),
    finishedAt: v.optional(v.number()),
    rows: v.number(),
    files: v.number(),
    bytes: v.number(),
    // An active row's verified page scope, captured before its archive step.
    rowPlace: v.optional(v.object({ docId: v.id('docs'), projectId: v.optional(v.id('projects')), folderId: v.optional(v.id('folders')), restrictedTo: v.optional(v.array(v.id('members'))) })),
    // The job removing the next batch, while one is due.
    next: v.optional(v.id('_scheduled_functions')),
    retryAt: v.optional(v.number()), supersededBy: v.optional(v.id('deletions')),
  }).index('by_workspaceId', ['workspaceId']).index('by_rootId_and_finishedAt', ['rootId', 'finishedAt'])
    .index('by_finishedAt_and_retryAt', ['finishedAt', 'retryAt'])
    .index('by_kind_and_rootId', ['kind', 'rootId']),
});
