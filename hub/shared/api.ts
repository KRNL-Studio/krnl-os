// The public RPC contract of krnl-api. Update it with the Rust handlers.
// The registry test checks the names and kinds. The hub checks arguments and results at each call.
import { anyApi, type FunctionReference, type SystemTableNames } from 'convex/server';
import type { GenericId } from 'convex/values';

import type { Theme, ThemeInput, AppearanceChoice, Own } from '../src/theme/contract';
import type { Property, DatabaseRow, ViewResult, ViewConfig } from './databases';

export type Id<T extends keyof Tables | SystemTableNames> = GenericId<T>;
export type Doc<T extends keyof Tables> = Tables[T];
export type FileArg = { storageId: Id<'_storage'>; name: string };
export type FileMetadata = FileArg & { size: number | null; contentType: string };
export type FileLink = FileMetadata & { url: string };
export type IssueFile = FileLink & { createdBy: Id<'members'> | null; activityId?: Id<'issueActivity'> };
type MessageArgs = {
  parentId?: Id<'messages'>;
  kind?: 'status' | 'note' | 'question' | 'result' | 'system';
  sendId?: string;
  needsReply?: boolean;
  body: string;
  channelId: Id<'channels'>;
  files?: FileArg[];
  /** On a reply that names nobody: the AI `messages:answers` says will answer it. */
  answerBy?: Id<'members'>;
  /** A reply for people only: no AI in the thread is told of it. */
  peopleOnly?: boolean;
};
export type Handoff = {
  id: string;
  doing: string;
  state: string;
  next: string;
  projectId?: Id<'projects'>;
  links: Array<{ title: string; path: string }>;
  to: string;
  writtenBy: string;
  takenBy?: string;
};
/** A line of someone's About me page. Its id names this version of the text. `writtenBy` and `confirmedBy`
 * read "Claude via Rohan", or "Rohan" for the person themselves. Nobody has confirmed an `old` one for 90 days. */
export type AboutLine = {
  id: string;
  text: string;
  old: boolean;
  writtenBy: string;
  writtenAt: number;
  confirmedBy: string;
  confirmedAt: number;
};
/** One change, with the line before and after it. A waiting one is an AI's suggestion. */
export type AboutChange = {
  id: Id<'aboutChanges'>;
  kind: 'add' | 'replace' | 'remove' | 'confirm' | 'undo';
  state: 'done' | 'waiting' | 'declined';
  by: string;
  at: number;
  canUndo: boolean;
  before?: string;
  after?: string;
};
/** AIs write freely, suggest and wait, or only read. The person can always write. */
export type AboutMode = 'write' | 'suggest' | 'read';
/** The caller's own page. `used` and the limits count Unicode characters. */
export type AboutMe = {
  lines: AboutLine[];
  used: number;
  limit: number;
  lineLimit: number;
  mode: AboutMode;
  sharedWith: Array<Id<'workspaces'>>;
  waiting: AboutChange[];
};
/** A knowledge page of type `decision`. It stands until it is archived or another replaces it. */
export type Decision = {
  id: Id<'docs'>;
  what: string;
  why: string;
  /** The page says more than `why` does. */
  cut: boolean;
  projectId: Id<'projects'> | null;
  decidedBy: string;
  savedBy: string;
  at: number;
  /** Where it was decided, or null when the caller cannot open that. */
  source:
    | null
    | { kind: 'conversation'; title: string }
    | { kind: 'issue' | 'doc' | 'message'; id: string; title: string; path: string };
  stands: boolean;
  replacedBy: null | { id: Id<'docs'>; what: string; path: string };
  revision: number;
  path: string;
};
/** With `syncs`, the workspace is kept on several computers, and none can be saved or changed in one yet. */
export type DecisionList = { decisions: Decision[]; more: boolean; syncs?: true };
export type TodayMoment = {
  id: string;
  at: number;
  kind:
    | 'issueCreated'
    | 'issueFinished'
    | 'issueReview'
    | 'issueAssigned'
    | 'issueAccepted'
    | 'issueDeclined'
    | 'issueDuplicate'
    | 'issueApproved'
    | 'changesRequested'
    | 'docCreated'
    | 'docEdited'
    | 'docApproved'
    | 'runApproved'
    | 'runFinished'
    | 'runFailed'
    | 'handoffSent'
    | 'handoffClosed';
  projectId: Id<'projects'> | null;
  /** With `app`, an AI did it through this person's connection and `name` reads "Claude via Rohan". */
  actor: { kind: 'member' | 'agent' | 'system'; id: string; name: string; app?: string };
  title: string;
  detail: string | null;
  target: { type: 'issue' | 'doc' | 'run' | 'handoff'; id: string; parentId?: string };
};
export type TodayDay = {
  date: string;
  timeZone: string;
  startsAt: number;
  endsAt: number;
  buckets: Array<{ at: number; count: number }>;
  moments: TodayMoment[];
  moreMoments: boolean;
};
type Tables = {
  aboutPages: {
    _id: Id<'aboutPages'>;
    _creationTime: number;
    userId: Id<'users'>;
    lines: Array<{
      id: string;
      text: string;
      writtenAt: number;
      writtenBy?: string;
      confirmedAt: number;
      confirmedBy?: string;
    }>;
    next: number;
    mode: AboutMode;
    sharedWith: Array<Id<'workspaces'>>;
    updatedAt: number;
  };
  aboutChanges: {
    _id: Id<'aboutChanges'>;
    _creationTime: number;
    userId: Id<'users'>;
    kind: AboutChange['kind'];
    state: AboutChange['state'];
    before?: Tables['aboutPages']['lines'][number];
    after?: Tables['aboutPages']['lines'][number];
    index: number;
    at: number;
    by?: string;
  };
  appearancePreferences: {
    _id: Id<'appearancePreferences'>;
    _creationTime: number;
    userId: Id<'users'>;
    value: AppearanceChoice;
  };
  workspaceAppearance: {
    _id: Id<'workspaceAppearance'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    value: AppearanceChoice;
  };
  savedThemes: {
    _id: Id<'savedThemes'>;
    _creationTime: number;
    userId: Id<'users'>;
    themeId: string;
    value: Theme;
  };
  boardComments: {
    _id: Id<'boardComments'>;
    _creationTime: number;
    threadId?: Id<'boardComments'>;
    resolvedAt?: number;
    resolvedBy?: Id<'members'>;
    workspaceId: Id<'workspaces'>;
    by: Id<'members'>;
    body: string;
    boardId: Id<'boards'>;
    cardId: string;
  };
  boards: {
    _id: Id<'boards'>;
    _creationTime: number;
    projectId?: Id<'projects'>;
    folderId?: Id<'folders'>;
    workspaceId: Id<'workspaces'>;
    name: string;
    createdBy: Id<'members'>;
    archived: boolean;
    board: string;
    updatedAt: number;
    theme: string;
    updatedBy: Id<'members'>;
    snapshotAt: number;
  };
  channels: {
    _id: Id<'channels'>;
    _creationTime: number;
    projectId?: Id<'projects'>;
    folderId?: Id<'folders'>;
    archivedAt?: number;
    topic?: string;
    lastMessageAt?: number;
    workspaceId: Id<'workspaces'>;
    name: string;
  };
  clientErrors: {
    _id: Id<'clientErrors'>;
    _creationTime: number;
    workspaceId?: Id<'workspaces'>;
    told?: boolean;
    commit?: string;
    digested?: number;
    message: string;
    source: 'browser' | 'server';
    route: string;
    fingerprint: string;
    firstSeen: number;
    lastSeen: number;
    count: number;
  };
  databaseForms: {
    _id: Id<'databaseForms'>;
    _creationTime: number;
    redirect?: string;
    dailyLimit?: number;
    tokenHash?: string;
    token?: string;
    publishedBy?: Id<'members'>;
    databaseId: Id<'databases'>;
    fields: Array<{ required: boolean; propertyId: string; label: string; help: string }>;
    workspaceId: Id<'workspaces'>;
    name: string;
    defaults: any;
    thankYou: string;
    enabled: boolean;
    actorId: Id<'members'>;
  };
  databaseImports: {
    _id: Id<'databaseImports'>;
    _creationTime: number;
    sourceNeeded?: number;
    workerId?: Id<'_scheduled_functions'>;
    headers?: Array<string>;
    keyProperty?: string;
    message?: string;
    finishedAt?: number;
    databaseId: Id<'databases'>;
    workspaceId: Id<'workspaces'>;
    batchId: string;
    status: 'done' | 'uploading' | 'checking' | 'writing' | 'failed';
    createdBy: Id<'members'>;
    done: number;
    total: number;
    updated: number;
    received: number;
    columns: Array<null | string>;
    added: number;
    errors: Array<{ row: number; message: string }>;
    errorCount: number;
    startedAt: number;
  };
  databaseTemplates: {
    _id: Id<'databaseTemplates'>;
    _creationTime: number;
    pageId?: Id<'docs'>;
    databaseId: Id<'databases'>;
    workspaceId: Id<'workspaces'>;
    name: string;
    values: any;
    order: number;
  };
  databases: {
    _id: Id<'databases'>;
    _creationTime: number;
    projectId?: Id<'projects'>;
    folderId?: Id<'folders'>;
    icon?: string;
    storedComputed?: Array<string>;
    computedLeases?: Array<{ propertyId: string; expiresAt: number }>;
    timeRefreshAt?: number;
    computedRelations?: Array<string>;
    defaultTemplateId?: Id<'databaseTemplates'>;
    watchers?: Array<Id<'members'>>;
    conversion?: {
      propertyId: string;
      cursor: null | string;
      batchId: string;
      target: {
        settings?: any;
        id: string;
        type:
          | 'number'
          | 'title'
          | 'text'
          | 'select'
          | 'multi_select'
          | 'status'
          | 'date'
          | 'person'
          | 'checkbox'
          | 'url'
          | 'email'
          | 'phone'
          | 'files'
          | 'created_time'
          | 'created_by'
          | 'edited_time'
          | 'edited_by'
          | 'unique_id'
          | 'relation'
          | 'rollup'
          | 'formula';
        name: string;
      };
    };
    workspaceId: Id<'workspaces'>;
    name: string;
    description: string;
    properties: Array<{
      settings?: any;
      id: string;
      type:
        | 'number'
        | 'title'
        | 'text'
        | 'select'
        | 'multi_select'
        | 'status'
        | 'date'
        | 'person'
        | 'checkbox'
        | 'url'
        | 'email'
        | 'phone'
        | 'files'
        | 'created_time'
        | 'created_by'
        | 'edited_time'
        | 'edited_by'
        | 'unique_id'
        | 'relation'
        | 'rollup'
        | 'formula';
      name: string;
    }>;
    rowCount: number;
    nextSequence: number;
    createdBy: Id<'members'>;
    archived: boolean;
  };
  deletions: {
    _id: Id<'deletions'>;
    _creationTime: number;
    workspaceId?: Id<'workspaces'>;
    by?: Id<'members'> | Id<'users'>;
    next?: Id<'_scheduled_functions'>;
    finishedAt?: number;
    supersededBy?: Id<'deletions'>;
    rowPlace?: {
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'>;
      restrictedTo?: Array<Id<'members'>>;
      docId: Id<'docs'>;
    };
    retryAt?: number;
    bytes: number;
    files: number;
    kind: 'board' | 'row' | 'message' | 'issue' | 'workspace' | 'project' | 'user' | 'doc' | 'database' | 'channel';
    startedAt: number;
    rootId: string;
    rows: number;
  };
  docs: {
    _id: Id<'docs'>;
    _creationTime: number;
    sourceId?: string;
    projectId?: Id<'projects'>;
    folderId?: Id<'folders'>;
    icon?: string;
    status?: 'in_review' | 'draft' | 'approved' | 'superseded';
    parentId?: Id<'docs'>;
    revision?: number;
    reviewedAt?: number;
    databaseRowId?: Id<'databaseRows'>;
    databaseTemplateId?: Id<'databaseTemplates'>;
    searchTail?: string;
    archivedWith?: Id<'docs'>;
    docType?: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
    /** What a decision says beyond its page. */
    decision?: {
      decidedBy?: string;
      client?: string;
      source?: { kind: 'conversation'; title: string } | { kind: 'issue' | 'doc' | 'message'; id: string };
    };
    tags?: Array<string>;
    sourceUrl?: string;
    sourceHash?: string;
    sourceRevision?: number;
    sourceBaseVersion?: number;
    restoreProvenance?: {
      sourceId?: string;
      workspaceId?: string;
      sourceHash?: string;
      documentId: string;
      restoredAt: number;
    };
    reviewedBy?: Id<'members'>;
    reviewDueAt?: number;
    supersededBy?: Id<'docs'>;
    metadataVersion?: number;
    revisionMaintenanceAt?: number;
    blocks?: any;
    font?: 'sans' | 'serif';
    workspaceId: Id<'workspaces'>;
    title: string;
    createdBy: Id<'members'>;
    archived: boolean;
    updatedAt: number;
    markdown: string;
    updatedBy: Id<'members'>;
  };
  folders: {
    _id: Id<'folders'>;
    _creationTime: number;
    parentId?: Id<'folders'>;
    restrictedTo?: Array<Id<'members'>>;
    workspaceId: Id<'workspaces'>;
    name: string;
    order: number;
    projectId: Id<'projects'>;
  };
  issueViews: {
    _id: Id<'issueViews'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    name: string;
    projectId: Id<'projects'>;
    memberId: Id<'members'>;
    view: {
      stale?: boolean;
      sort: null | { by: 'due' | 'title' | 'created' | 'priority' | 'updated'; dir: 'asc' | 'desc' };
      labels: Array<string>;
      q: string;
      who: 'agents' | 'none' | 'all' | 'me';
      folder: string;
      pins: boolean;
      priorities: Array<number>;
      statuses: Array<'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'>;
    };
  };
  issues: {
    _id: Id<'issues'>;
    _creationTime: number;
    workQueue?: {
      expiresAt?: number;
      runId?: Id<'runs'>;
      claimedBy?: Id<'members'>;
      summary?: string;
      pullRequest?: string;
      evidenceUrl?: string;
      reviewedAt?: number;
      reviewNote?: string;
      dependsOn: Array<Id<'issues'>>;
      reviewerId: Id<'members'>;
      budgetMinutes: number;
      maxAttempts: number;
      attempts: number;
      revision: number;
      state: 'in_review' | 'canceled' | 'queued' | 'working' | 'accepted';
    };
    folderId?: Id<'folders'>;
    description?: string;
    parentId?: Id<'issues'>;
    assigneeId?: Id<'members'>;
    dueDate?: string;
    updatedAt?: number;
    createdAt?: number;
    descriptionRevision?: number;
    descriptionBy?: Id<'members'>;
    revision?: number;
    claim?: { runId?: Id<'runs'>; sessionId?: Id<'liveSessions'>; at: number; memberId: Id<'members'> };
    completedAt?: number;
    statusAt?: number;
    review?: { round: number; blocking: number; verdict: 'approve' | 'changes' };
    extraRounds?: number;
    children?: { done: number; total: number };
    ticks?: Array<{ ref?: string; at: number; by: Id<'members'>; text: string }>;
    duplicateOf?: Id<'issues'>;
    number: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    title: string;
    status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
    priority: number;
    creatorId: Id<'members'>;
    /** The app that filed it as its creator, and the creator's name then. */
    mcpClient?: string;
    mcpVia?: string;
    labels: Array<string>;
    rank: number;
  };
  liveSessions: {
    _id: Id<'liveSessions'>;
    _creationTime: number;
    issueId?: Id<'issues'>;
    cwd?: string;
    endedAt?: number;
    workspaceId: Id<'workspaces'>;
    startedAt: number;
    keyId: Id<'apiKeys'>;
    agentId: Id<'members'>;
    ownerId: Id<'members'>;
    cli: 'claude' | 'codex';
    cliSessionId: string;
    handle: string;
    lastSeenAt: number;
  };
  members: {
    _id: Id<'members'>;
    _creationTime: number;
    agent?: {
      instructions?: string;
      instructionsBy?: Id<'members'>;
      hostId?: Id<'members'>;
      keyId?: Id<'apiKeys'>;
      createdBy: Id<'members'>;
      runtime: 'local';
    };
    userId?: Id<'users'>;
    removed?: boolean;
    mergedInto?: Id<'members'>;
    archivedAt?: number;
    archivedBy?: Id<'members'>;
    workspaceId: Id<'workspaces'>;
    name: string;
    kind: 'human' | 'agent';
    role: 'owner' | 'admin' | 'member' | 'guest';
  };
  messages: {
    mcpClient?: string;
    mcpVia?: string;
    files?: FileMetadata[];
    _id: Id<'messages'>;
    _creationTime: number;
    editedAt?: number;
    parentId?: Id<'messages'>;
    sendId?: string;
    needsReply?: boolean;
    noOneAsked?: boolean;
    resolved?: boolean;
    issueId?: Id<'issues'>;
    runId?: Id<'runs'>;
    sessionId?: Id<'liveSessions'>;
    deletedAt?: number;
    replyCount?: number;
    lastReplyAt?: number;
    voices?: Array<Id<'members'>>;
    createdAt?: number;
    mentions: Array<Id<'members'>>;
    workspaceId: Id<'workspaces'>;
    body: string;
    kind: 'status' | 'note' | 'question' | 'result' | 'system';
    channelId: Id<'channels'>;
    authorId: Id<'members'>;
  };
  projects: {
    _id: Id<'projects'>;
    _creationTime: number;
    whatChanged?:
      | {
          workspaceId?: string;
          name?: string;
          change?: string;
          tokenId?: string;
          slug?: string;
          origin: string;
          productId: string;
          credential: string;
        }
      | Array<{
          workspaceId?: string;
          name?: string;
          change?: string;
          tokenId?: string;
          slug?: string;
          origin: string;
          productId: string;
          credential: string;
        }>;
    description?: string;
    whatChangedLease?: { productId?: string; id: string; until: number };
    whatChangedOpen?: Array<{
      at: number;
      id: string;
      workspaceId: string;
      origin: string;
      subject: string;
      tries: number;
    }>;
    whatsTrueLease?: { id: string; until: number };
    deletingAt?: number;
    deletionId?: Id<'deletions'>;
    moving?: {
      next?: Id<'_scheduled_functions'>;
      folders: Array<{ to: Id<'folders'>; from: Id<'folders'> }>;
      to: Id<'projects'>;
      top: Id<'folders'>;
    };
    movingIn?: Id<'projects'>;
    noRepository?: boolean;
    workspaceId: Id<'workspaces'>;
    name: string;
    order: number;
    status: 'archived' | 'done' | 'active' | 'paused';
    color: string;
    key: string;
    nextIssueNumber: number;
  };
  releaseFeeds: {
    _id: Id<'releaseFeeds'>;
    _creationTime: number;
    last?: { at: number; message: string; ok: boolean };
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    productId: string;
    addedBy: Id<'members'>;
    repoId: number;
    githubRepoId: Id<'githubRepos'>;
    mode: 'pulls' | 'pushes';
  };
  reviews: {
    _id: Id<'reviews'>;
    _creationTime: number;
    commit?: string;
    model?: string;
    pr?: string;
    at: number;
    workspaceId: Id<'workspaces'>;
    by: Id<'members'>;
    issueId: Id<'issues'>;
    round: number;
    verdict: 'approve' | 'changes';
    reviewer: string;
    findings: Array<{ issueId?: Id<'issues'>; text: string; blocking: boolean }>;
  };
  runRequests: {
    _id: Id<'runRequests'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    agentId: Id<'members'>;
    askerId: Id<'members'>;
    ownerId: Id<'members'>;
    deviceKeyId: Id<'apiKeys'>;
    messageId?: Id<'messages'>;
    threadId?: Id<'messages'>;
    projectId?: Id<'projects'>;
    issueId?: Id<'issues'>;
    activityId?: Id<'issueActivity'>;
    prompt: string;
    channelId?: Id<'channels'>;
    agent: string;
    device: string;
    owner: string;
    asker: string;
    place: string;
    expiresAt: number;
    files: FileMetadata[];
  };
  runs: {
    _id: Id<'runs'>;
    _creationTime: number;
    tokenHash?: string;
    order?: number;
    projectId?: Id<'projects'>;
    startedAt?: number;
    instructions?: string;
    instructionsBy?: Id<'members'>;
    channelId?: Id<'channels'>;
    issueId?: Id<'issues'>;
    claimedBy?: string;
    level?: 'edit' | 'chat';
    waiting?: string;
    threadId?: Id<'messages'>;
    device?: string;
    afterRunId?: Id<'runs'>;
    starterId?: Id<'members'>;
    requesterOwnerId?: Id<'members'>;
    accountableStarterIds?: Array<Id<'members'>>;
    sentBy?: Id<'members'>;
    approvedLevel?: 'chat' | 'edit';
    attribution?: string;
    deviceKeyId?: Id<'apiKeys'>;
    requeuedAt?: number;
    preamble?: string;
    cwd?: string;
    parentRunId?: Id<'runs'>;
    depth?: number;
    threadQuotaId?: Id<'messages'>;
    chainRootId?: Id<'runs'>;
    requesterKeyId?: Id<'apiKeys'>;
    conversation?: string;
    audience?: string;
    resume?: { cwd?: string; live?: Id<'liveSessions'>; sessionId: string };
    actedAt?: number;
    /** When its answer was in the thread it was asked in. What is left of the run is its closing. */
    answeredAt?: number;
    heartbeatAt?: number;
    releaseHash?: string;
    claimNonceHash?: string;
    unstarted?: boolean;
    launchState?: 'pending' | 'authorized';
    outstandingHold?: boolean;
    retained?: boolean;
    releasedAt?: number;
    heldOn?: Id<'apiKeys'>;
    foreignHold?: boolean;
    endedAt?: number;
    exit?: number;
    tail?: string;
    workspaceId: Id<'workspaces'>;
    expiresAt: number;
    status: 'done' | 'failed' | 'queued' | 'running' | 'cancelled';
    agentId: Id<'members'>;
    requestedBy: Id<'members'>;
    prompt: string;
  };
  signIns: { _id: Id<'signIns'>; _creationTime: number; at: number; sid: string };
  users: {
    _id: Id<'users'>;
    _creationTime: number;
    email?: string;
    tokenIdentifier?: string;
    avatarUrl?: string;
    lastWorkspaceId?: Id<'workspaces'>;
    previousTokenIdentifier?: string;
    historyWatch?: { at: number; claude: boolean; jev: boolean };
    deletion?:
      | { at: number; requestedAt: number; job: Id<'_scheduled_functions'>; cloud?: false }
      | { at: number; requestedAt: number; cloud: true };
    terms?: { at: number; version: number };
    name: string;
  };
  workingRules: {
    _id: Id<'workingRules'>;
    _creationTime: number;
    projectId?: Id<'projects'>;
    review?: { blocking: Array<string>; maxRounds: number };
    workspaceId: Id<'workspaces'>;
    text: string;
    updatedAt: number;
    revision: number;
    updatedBy: Id<'members'>;
  };
  workspaces: {
    _id: Id<'workspaces'>;
    _creationTime: number;
    deletion?: { at: number; by: Id<'users'>; requestedAt: number; job: Id<'_scheduled_functions'> };
    agentTriage?: boolean;
    /** Whether members may share the projects they can edit. Off unless set. */
    membersCanShare?: boolean;
    /** False: only owners and admins may bring their own AIs in. */
    ownAis?: boolean;
    name: string;
    createdBy: Id<'users'>;
    color: string;
  };
  boardOps: {
    _id: Id<'boardOps'>;
    _creationTime: number;
    label: string;
    by: Id<'members'>;
    boardId: Id<'boards'>;
    hid: string;
    op: string;
    inv: string;
  };
  issueActivity: {
    _id: Id<'issueActivity'>;
    _creationTime: number;
    /** The app that did this as the author, and the author's name then. */
    mcpClient?: string;
    mcpVia?: string;
    github?: { login?: string; url: string };
    authorId?: Id<'members'>;
    source?: { name: string; url: string };
    relatedIssueId?: Id<'issues'>;
    body: string;
    kind: 'change' | 'comment';
    issueId: Id<'issues'>;
  };
  databaseRows: {
    _id: Id<'databaseRows'>;
    _creationTime: number;
    pageId?: Id<'docs'>;
    parentId?: Id<'databaseRows'>;
    ancestors?: Array<Id<'databaseRows'>>;
    hierarchyOrder?: Array<number>;
    computedErrors?: any;
    pendingConversion?: { propertyId: string; batchId: string; searchText: string; value: any };
    databaseId: Id<'databases'>;
    workspaceId: Id<'workspaces'>;
    values: any;
    order: number;
    createdBy: Id<'members'>;
    archived: boolean;
    editedBy: Id<'members'>;
    editedAt: number;
    sequence: number;
    searchText: string;
  };
  databaseRelationEdges: {
    _id: Id<'databaseRelationEdges'>;
    _creationTime: number;
    sourceId: Id<'databaseRows'>;
    propertyId: string;
    targetId: Id<'databaseRows'>;
    databaseId: Id<'databases'>;
  };
  databaseConfirmations: {
    _id: Id<'databaseConfirmations'>;
    _creationTime: number;
    databaseId: Id<'databases'>;
    workspaceId: Id<'workspaces'>;
    by: Id<'members'>;
    signature: string;
    targets: Array<{ rowId: Id<'databaseRows'>; snapshot: string }>;
    totalMatched: number;
    cursor: null | string;
    batchId: string;
    expiresAt: number;
  };
  databaseComments: {
    _id: Id<'databaseComments'>;
    _creationTime: number;
    databaseId: Id<'databases'>;
    workspaceId: Id<'workspaces'>;
    by: Id<'members'>;
    rowId: Id<'databaseRows'>;
    body: string;
  };
  databaseViews: {
    _id: Id<'databaseViews'>;
    _creationTime: number;
    createdBy?: Id<'members'>;
    visibility?: 'shared' | 'personal';
    databaseId: Id<'databases'>;
    type: 'table' | 'board' | 'list' | 'gallery' | 'calendar' | 'timeline';
    workspaceId: Id<'workspaces'>;
    name: string;
    order: number;
    config: any;
  };
  databaseChanges: {
    _id: Id<'databaseChanges'>;
    _creationTime: number;
    undoDatabaseId?: Id<'databases'>;
    derived?: boolean;
    undoneBy?: string;
    undo?: boolean;
    pending?: boolean;
    relationDatabaseId?: string;
    kind?: 'created';
    at: number;
    propertyId: string;
    databaseId: Id<'databases'>;
    workspaceId: Id<'workspaces'>;
    by: Id<'members'>;
    rowId: Id<'databaseRows'>;
    batchId: string;
    before: any;
    after: any;
  };
  issueBulkJobs: {
    _id: Id<'issueBulkJobs'>;
    _creationTime: number;
    change?: {
      status?: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      priority?: number;
      assigneeId?: null | Id<'members'>;
      dueDate?: null | string;
      addLabels?: Array<string>;
      removeLabels?: Array<string>;
    };
    undone?: boolean;
    workspaceId: Id<'workspaces'>;
    by: Id<'members'>;
    kind: 'undo' | 'update';
    total: number;
    pieces: number;
    phase: 'change' | 'done' | 'tell' | 'seen';
    next: number;
    processed: number;
    updated: number;
    kept: number;
    skipped: number;
    updatedAt: number;
  };
  issueBulkPieces: {
    _id: Id<'issueBulkPieces'>;
    _creationTime: number;
    undo?: string;
    told?: string;
    jobId: Id<'issueBulkJobs'>;
    index: number;
    issueIds: Array<Id<'issues'>>;
  };
  databaseImportChunks: {
    _id: Id<'databaseImportChunks'>;
    _creationTime: number;
    originalRecords?: string;
    importId: Id<'databaseImports'>;
    offset: number;
    records: string | Array<Array<string>>;
  };
  apiKeys: {
    _id: Id<'apiKeys'>;
    _creationTime: number;
    lastUsedAt?: number;
    runnerStopped?: boolean;
    scope?: { projects: Array<Id<'projects'>>; expiresAt: number; level: 'read' | 'write' };
    updateRequestedAt?: number;
    runSettings?: {
      push?: Array<Id<'members'>>;
      levels?: Array<{
        agents?: Array<{ level: 'edit' | 'chat'; agentId: Id<'members'> }>;
        memberId: Id<'members'>;
        level: 'edit' | 'chat';
      }>;
      agentDailyLimit?: number;
      dailyLimit: number;
      allowed: Array<Id<'members'>>;
      overrides: Array<{ memberId: Id<'members'>; limit: null | number }>;
    };
    invited?: boolean;
    workspaceId: Id<'workspaces'>;
    label: string;
    tokenHash: string;
    createdBy: Id<'members'>;
    perms: {
      agents: 'none' | 'view' | 'comment' | 'edit';
      boards: 'none' | 'view' | 'comment' | 'edit';
      docs: 'none' | 'view' | 'comment' | 'edit';
      issues: 'none' | 'view' | 'comment' | 'edit';
      chat: 'none' | 'view' | 'comment' | 'edit';
    };
    revoked: boolean;
    hint: string;
  };
  grants: {
    _id: Id<'grants'>;
    _creationTime: number;
    projectId?: Id<'projects'>;
    workspaceId: Id<'workspaces'>;
    perms: {
      agents: 'none' | 'view' | 'comment' | 'edit';
      boards: 'none' | 'view' | 'comment' | 'edit';
      docs: 'none' | 'view' | 'comment' | 'edit';
      issues: 'none' | 'view' | 'comment' | 'edit';
      chat: 'none' | 'view' | 'comment' | 'edit';
    };
    memberId: Id<'members'>;
  };
  roomCodes: {
    _id: Id<'roomCodes'>;
    _creationTime: number;
    expiresAt?: number;
    projectId?: Id<'projects'>;
    maxUses?: number;
    workspaceId: Id<'workspaces'>;
    createdBy: Id<'members'>;
    role: 'owner' | 'admin' | 'member' | 'guest';
    perms: {
      agents: 'none' | 'view' | 'comment' | 'edit';
      boards: 'none' | 'view' | 'comment' | 'edit';
      docs: 'none' | 'view' | 'comment' | 'edit';
      issues: 'none' | 'view' | 'comment' | 'edit';
      chat: 'none' | 'view' | 'comment' | 'edit';
    };
    code: string;
    /** The one address an invitation is for (sharing:share). */
    email?: string;
    display: string;
    uses: number;
    revoked: boolean;
  };
  pins: {
    _id: Id<'pins'>;
    _creationTime: number;
    build?: string;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    url: string;
    createdBy: Id<'members'>;
    target: {
      name?: string;
      text?: string;
      role?: string;
      testId?: string;
      domId?: string;
      tag: string;
      css: Array<string>;
      rect: { x: number; y: number; w: number; h: number };
      point: { x: number; y: number };
    };
    origin: string;
    issueId: Id<'issues'>;
    siteId: Id<'sites'>;
    page: {
      theme?: 'light' | 'dark';
      title: string;
      viewport: { w: number; h: number; dpr: number };
      scrollY: number;
      userAgent: string;
    };
    evidence: {
      console: Array<{ at: number; text: string; level: string }>;
      network: Array<{ at: number; status: number; url: string; method: string; ms: number }>;
      steps: Array<{ at: number; label: string; kind: string }>;
    };
    route: string;
  };
  issueMoves: {
    _id: Id<'issueMoves'>;
    _creationTime: number;
    key?: string;
    number: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    issueId: Id<'issues'>;
  };
  retiredKeys: {
    _id: Id<'retiredKeys'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    key: string;
  };
  issueDescriptions: {
    _id: Id<'issueDescriptions'>;
    _creationTime: number;
    description: string;
    authorId: Id<'members'>;
    issueId: Id<'issues'>;
    revision: number;
  };
  sites: {
    _id: Id<'sites'>;
    _creationTime: number;
    folderId?: Id<'folders'>;
    archived?: boolean;
    priority?: number;
    assigneeId?: Id<'members'>;
    workspaceId: Id<'workspaces'>;
    name: string;
    projectId: Id<'projects'>;
    createdBy: Id<'members'>;
    origins: Array<string>;
  };
  siteConnections: {
    _id: Id<'siteConnections'>;
    _creationTime: number;
    lastUsedAt?: number;
    revokedAt?: number;
    workspaceId: Id<'workspaces'>;
    tokenHash: string;
    expiresAt: number;
    origin: string;
    memberId: Id<'members'>;
    siteId: Id<'sites'>;
  };
  errorDigests: {
    _id: Id<'errorDigests'>;
    _creationTime: number;
    finishedAt?: number;
    told: Array<Id<'workspaces'>>;
    errors: number;
    startedAt: number;
    day: string;
  };
  staleDigests: {
    _id: Id<'staleDigests'>;
    _creationTime: number;
    finishedAt?: number;
    cursor: null | string;
    startedAt: number;
    day: string;
    notices: number;
  };
  issueMedia: FileMetadata & {
    _id: Id<'issueMedia'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    issueId: Id<'issues'>;
  } & (
    | { role: 'page' | 'element'; createdBy: Id<'members'>; size: number }
    | { role: 'attachment'; createdBy?: Id<'members'>; activityId?: Id<'issueActivity'> }
  );
  githubInstallations: {
    _id: Id<'githubInstallations'>;
    _creationTime: number;
    suspended?: boolean;
    workspaceId: Id<'workspaces'>;
    installationId: number;
    account: string;
    accountType: string;
    addedBy: Id<'members'>;
  };
  githubRepos: {
    _id: Id<'githubRepos'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    installationId: number;
    addedBy: Id<'members'>;
    repoId: number;
    fullName: string;
    defaultBranch: string;
    private: boolean;
    automation: boolean;
  };
  releaseSends: {
    _id: Id<'releaseSends'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    until: number;
  };
  releaseFeedQueue: {
    _id: Id<'releaseFeedQueue'>;
    _creationTime: number;
    sendId?: Id<'releaseSends'>;
    relinks?: number;
    relinkedFor?: string;
    due: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    tries: number;
    state: 'waiting' | 'stopped';
    feedId: Id<'releaseFeeds'>;
    capture: any;
  };
  githubStrays: {
    _id: Id<'githubStrays'>;
    _creationTime: number;
    dismissed?: boolean;
    number: number;
    at: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    url: string;
    key: string;
    installationId: number;
    repoId: number;
    repo: string;
  };
  githubProposals: {
    _id: Id<'githubProposals'>;
    _creationTime: number;
    author?: string;
    number: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    title: string;
    url: string;
    issueId: Id<'issues'>;
    repoId: number;
    repo: string;
    mergedAt: number;
  };
  githubLinks: {
    _id: Id<'githubLinks'>;
    _creationTime: number;
    number?: number;
    state?: 'open' | 'draft' | 'closed' | 'merged';
    author?: string;
    mergedAt?: number;
    importSource?: string;
    sha?: string;
    branch?: string;
    headSha?: string;
    checks?: 'pending' | 'success' | 'failure';
    closes?: boolean;
    at: number;
    workspaceId: Id<'workspaces'>;
    projectId: Id<'projects'>;
    title: string;
    url: string;
    kind: 'commit' | 'pull' | 'issue';
    issueId: Id<'issues'>;
    repoId: number;
    repo: string;
  };
  whatsTrueLinks: {
    _id: Id<'whatsTrueLinks'>;
    _creationTime: number;
    tokenId?: string;
    remoteWorkspaceId?: string;
    workspaceId: Id<'workspaces'>;
    name: string;
    projectId: Id<'projects'>;
    origin: string;
    productId: string;
    credential: string;
    slug: string;
    enabledBy: Id<'members'>;
  };
  whatsTrueEvents: {
    _id: Id<'whatsTrueEvents'>;
    _creationTime: number;
    issueId?: Id<'issues'>;
    at: number;
    projectId: Id<'projects'>;
    result: any;
    eventId: string;
  };
  githubDeliveries: { _id: Id<'githubDeliveries'>; _creationTime: number; at: number; deliveryId: string };
  changelogEntries: {
    _id: Id<'changelogEntries'>;
    _creationTime: number;
    author?: string;
    workspaceId: Id<'workspaces'>;
    name: string;
    projectId: Id<'projects'>;
    url: string;
    issueIds: Array<Id<'issues'>>;
    tag: string;
    repoId: number;
    repo: string;
    releaseId: number;
    notes: string;
    prerelease: boolean;
    publishedAt: number;
  };
  docEdits: {
    _id: Id<'docEdits'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    memberId: Id<'members'>;
    docId: Id<'docs'>;
    fromVersion: number;
  };
  mcpClients: {
    _id: Id<'mcpClients'>;
    _creationTime: number;
    name: string;
    createdAt: number;
    clientId: string;
    redirectUris: Array<string>;
  };
  mcpGrants: {
    _id: Id<'mcpGrants'>;
    _creationTime: number;
    revokedAt?: number;
    agentKeyId?: Id<'apiKeys'>;
    agentName?: string;
    workspaceId: Id<'workspaces'>;
    userId: Id<'users'>;
    memberId: Id<'members'>;
    createdAt: number;
    clientId: string;
    scope: 'read' | 'write';
    resource: string;
  };
  mcpCodes: {
    _id: Id<'mcpCodes'>;
    _creationTime: number;
    usedAt?: number;
    expiresAt: number;
    clientId: string;
    resource: string;
    codeHash: string;
    grantId: Id<'mcpGrants'>;
    redirectUri: string;
    challenge: string;
  };
  mcpTokens: {
    _id: Id<'mcpTokens'>;
    _creationTime: number;
    revokedAt?: number;
    usedAt?: number;
    tokenHash: string;
    expiresAt: number;
    kind: 'access' | 'refresh';
    grantId: Id<'mcpGrants'>;
    family: string;
  };
  ssoCodes: {
    _id: Id<'ssoCodes'>;
    _creationTime: number;
    sub: string;
    name: string;
    expiresAt: number;
    email: string;
    clientId: string;
    codeHash: string;
    redirectUri: string;
    challenge: string;
    sid: string;
    nonce: string;
    emailVerified: boolean;
  };
  ssoSessions: { _id: Id<'ssoSessions'>; _creationTime: number; at: number; clientId: string; sid: string };
  docRevisions: {
    _id: Id<'docRevisions'>;
    _creationTime: number;
    kind?: 'status' | 'created' | 'edit' | 'restore';
    updatedAt?: number;
    markdown?: string;
    blocks?: any;
    restoredFrom?: number;
    protected?: boolean;
    reason?: string;
    workspaceId: Id<'workspaces'>;
    createdBy: Id<'members'>;
    createdAt: number;
    revision: number;
    docId: Id<'docs'>;
  };
  docLinks: {
    _id: Id<'docLinks'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    fromId: Id<'docs'>;
    toId: Id<'docs'>;
  };
  docMedia: FileMetadata & {
    _id: Id<'docMedia'>;
    _creationTime: number;
    removedAt?: number;
    retainedPlace?: {
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'> | 'unresolved';
      restrictedTo?: Array<Id<'members'>>;
    };
    workspaceId: Id<'workspaces'>;
    createdBy: Id<'members'>;
    docId: Id<'docs'>;
  };
  boardMedia: {
    _id: Id<'boardMedia'>;
    _creationTime: number;
    name: string;
    storageId: Id<'_storage'>;
    boardId: Id<'boards'>;
  };
  agentStatus: {
    _id: Id<'agentStatus'>;
    _creationTime: number;
    projects?: boolean;
    device?: string;
    aloneAt?: number;
    kit?: string;
    platform?: string;
    updateRequestedAt?: number;
    workspaceId: Id<'workspaces'>;
    memberId: Id<'members'>;
    lastSeen: number;
    doing: string;
    runner: boolean;
  };
  runIssues: {
    _id: Id<'runIssues'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    issueId: Id<'issues'>;
    runId: Id<'runs'>;
    agentId: Id<'members'>;
    runOrder: number;
  };
  agentSessions: {
    _id: Id<'agentSessions'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    sessionId: string;
    agentId: Id<'members'>;
    deviceKeyId: Id<'apiKeys'>;
    cwd: string;
    conversation: string;
    audience: string;
    ownerId: Id<'members'>;
    lastRunAt: number;
    turns: number;
  };
  runRefusals: {
    _id: Id<'runRefusals'>;
    _creationTime: number;
    workspaceId: Id<'workspaces'>;
    starterId: Id<'members'>;
    deviceKeyId: Id<'apiKeys'>;
    notifiedAt: number;
  };
  pairings: {
    _id: Id<'pairings'>;
    _creationTime: number;
    keyId?: Id<'apiKeys'>;
    device?: string;
    invited?: boolean;
    found?: Array<{ note?: string; name: string; ready: boolean }>;
    workspaceId: Id<'workspaces'>;
    label: string;
    expiresAt: number;
    createdBy: Id<'members'>;
    perms: {
      agents: 'none' | 'view' | 'comment' | 'edit';
      boards: 'none' | 'view' | 'comment' | 'edit';
      docs: 'none' | 'view' | 'comment' | 'edit';
      issues: 'none' | 'view' | 'comment' | 'edit';
      chat: 'none' | 'view' | 'comment' | 'edit';
    };
    codeHash: string;
  };
  notifications: {
    _id: Id<'notifications'>;
    _creationTime: number;
    /** The app that did it through the actor's connection, and whose connection it was. */
    mcpClient?: string;
    mcpVia?: string;
    preview?: string;
    actorId?: Id<'members'>;
    issueIds?: Array<Id<'issues'>>;
    channelId?: Id<'channels'>;
    issueId?: Id<'issues'>;
    runId?: Id<'runs'>;
    sessionId?: Id<'liveSessions'>;
    docId?: Id<'docs'>;
    boardId?: Id<'boards'>;
    cardId?: string;
    messageId?: Id<'messages'>;
    blockId?: string;
    actorRunId?: Id<'runs'>;
    actorRunPeople?: Array<Id<'members'>>;
    boardCommentId?: Id<'boardComments'>;
    readAt?: number;
    doneAt?: number;
    snoozedUntil?: number;
    returnedAt?: number;
    workspaceId: Id<'workspaces'>;
    title: string;
    kind:
      | 'errors'
      | 'comment'
      | 'question'
      | 'stale'
      | 'mention'
      | 'reply'
      | 'assigned'
      | 'run'
      | 'form_response'
      | 'workspace'
      | 'rules';
    recipientId: Id<'members'>;
  };
  historySessions: {
    _id: Id<'historySessions'>;
    _creationTime: number;
    searchText?: string;
    kind?: string;
    topic?: string;
    summary?: string;
    branch?: string;
    cwd?: string;
    automated?: boolean;
    parent?: string;
    heading?: string;
    clusteredAt?: number;
    outcome?: string;
    conf?: { kind: number; topic: number; outcome: number };
    flagged?: boolean;
    labelledBy?: 'claude' | 'jev';
    writtenAt?: number;
    labeledCount?: number;
    judgedAt?: number;
    sourceId: string;
    title: string;
    startedAt: number;
    userId: Id<'users'>;
    source: string;
    endedAt: number;
    project: string;
    messageCount: number;
  };
  historyNodes: {
    _id: Id<'historyNodes'>;
    _creationTime: number;
    kind?: string;
    topic?: string;
    outcome?: string;
    flagged?: boolean;
    messages: number;
    title: string;
    userId: Id<'users'>;
    sessionId: Id<'historySessions'>;
    source: string;
    endedAt: number;
    project: string;
  };
  historyMessages: {
    _id: Id<'historyMessages'>;
    _creationTime: number;
    at: number;
    text: string;
    role: 'user' | 'assistant';
    userId: Id<'users'>;
    sessionId: Id<'historySessions'>;
    source: string;
    project: string;
    seq: number;
  };
  historyItems: {
    _id: Id<'historyItems'>;
    _creationTime: number;
    topic?: string;
    state?: 'resolved' | 'superseded';
    conf?: number;
    flagged?: boolean;
    at: number;
    type: 'open' | 'decision';
    text: string;
    userId: Id<'users'>;
    sessionId: Id<'historySessions'>;
    project: string;
    seq: number;
  };
};
export type Perms = {
  agents: 'none' | 'view' | 'comment' | 'edit';
  boards: 'none' | 'view' | 'comment' | 'edit';
  docs: 'none' | 'view' | 'comment' | 'edit';
  issues: 'none' | 'view' | 'comment' | 'edit';
  chat: 'none' | 'view' | 'comment' | 'edit';
};
export type PinTarget = {
  name?: string;
  text?: string;
  role?: string;
  testId?: string;
  domId?: string;
  tag: string;
  css: Array<string>;
  rect: { x: number; y: number; w: number; h: number };
  point: { x: number; y: number };
};
export type PinPage = {
  theme?: 'light' | 'dark';
  title: string;
  viewport: { w: number; h: number; dpr: number };
  scrollY: number;
  userAgent: string;
};
export type PinEvidence = {
  console: Array<{ at: number; text: string; level: string }>;
  network: Array<{ at: number; status: number; url: string; method: string; ms: number }>;
  steps: Array<{ at: number; label: string; kind: string }>;
};

type BoardThread = {
  _id: Id<'boardComments'>;
  cardId: string;
  resolved: boolean;
  resolvedBy: null | string;
  comments: Array<{ _id: Id<'boardComments'>; body: string; author: string; at: number; canRemove: boolean }>;
};
type BoardPreviewBox = { x: number; y: number; w: number; h: number; label: string };
type ExportPlan = {
  scope: 'personal' | 'workspace';
  name: string;
  by: string;
  tables: Array<string>;
  skipped: Array<{ table: string; why: string }>;
  removed: Array<{ table: string; fields: Array<string> }>;
};
type Row = { _id: string; _creationTime: number; [key: string]: any };
type ExportPage = {
  rows: Array<Row>;
  files: Array<{ path: string; text: string }>;
  attachments: Array<{ storageId: string; name: string }>;
  warnings: Array<string>;
  cursor: null | string;
  messageStaging?: Array<{ author?: string; channelDir?: string; parent?: string; key: string }>;
};
type SessionHit = {
  sessionId: Id<'historySessions'>;
  title: string;
  project: string;
  source: string;
  summary?: string;
  kind?: string;
  outcome?: string;
  topic?: string;
  flagged?: boolean;
  endedAt: number;
};
type ItemHit = {
  id: Id<'historyItems'>;
  sessionId: Id<'historySessions'>;
  seq: number;
  type: 'open' | 'decision';
  text: string;
  state?: 'resolved' | 'superseded';
  flagged?: boolean;
  project: string;
  topic?: string;
  at: number;
  title: string;
};
type Hit = {
  automated?: boolean;
  sessionId: Id<'historySessions'>;
  seq: number;
  role: 'user' | 'assistant';
  at: number;
  text: string;
  title: string;
  project: string;
  source: string;
};
export type LibraryKind = 'page' | 'table' | 'canvas' | 'app' | 'file';
/** One line of a page as its picture shows it: a heading, paragraph, list item, to-do, code, quote, picture, table,
 *  divider or embed, and how many letters long. */
export type PageShape = Array<['h' | 'p' | 'l' | 'c' | 'q' | 'i' | 't' | 'd' | 'e', number]>;
/** A table's first rows: how long each name is, then a bar from 0 to 1 or the length of a second column's words. */
export type TableShape = { of: 'bars' | 'words'; rows: Array<[number, number]> };
/** A canvas's first cards, in the canvas's own units: left, top, width, height and how many letters it holds. */
export type CanvasShape = Array<[number, number, number, number, number]>;
type LibraryRow = {
  title: string;
  madeAt: number;
  editedAt: number;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  icon?: string;
  pinned?: true;
  by: { id: Id<'members'>; name: string; kind: 'human' | 'agent' };
};
export type LibraryItem = LibraryRow &
  (
    | {
        kind: 'page';
        id: Id<'docs'>;
        docType: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
        status: 'in_review' | 'draft' | 'approved' | 'superseded' | 'review_overdue';
        revision: number;
        /** The page it is under. */
        page?: { id: Id<'docs'>; title: string };
        shape?: PageShape;
      }
    | { kind: 'table'; id: Id<'databases'>; count: number; shape?: TableShape }
    | { kind: 'canvas'; id: Id<'boards'>; count?: number; shape?: CanvasShape }
    | { kind: 'app'; id: string; shape?: string[] }
    | {
        kind: 'file';
        id: Id<'docMedia'>;
        fileId: Id<'_storage'>;
        contentType: string;
        size: number | null;
        /** The page it is in. */
        page: { id: Id<'docs'>; title: string };
      }
  );
type SearchHit = {
  type: 'board' | 'row' | 'message' | 'issue' | 'doc';
  id: string;
  title: string;
  snippet: string;
  url: string;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  docId?: Id<'docs'>;
  revision?: number;
  status?: string;
  docType?: string;
  updatedAt: number;
  citation: { id: string; url: string; title: string; revision?: number };
};
type DocReference = {
  sourceId?: string;
  _creationTime: number;
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  icon?: string;
  title: string;
  status?: 'in_review' | 'draft' | 'approved' | 'superseded';
  createdBy: Id<'members'>;
  archived: boolean;
  parentId?: Id<'docs'>;
  updatedAt: number;
  revision?: number;
  reviewedAt?: number;
  databaseRowId?: Id<'databaseRows'>;
  databaseTemplateId?: Id<'databaseTemplates'>;
  searchTail?: string;
  updatedBy: Id<'members'>;
  archivedWith?: Id<'docs'>;
  docType?: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
  tags?: Array<string>;
  sourceUrl?: string;
  sourceHash?: string;
  sourceRevision?: number;
  sourceBaseVersion?: number;
  restoreProvenance?: {
    sourceId?: string;
    workspaceId?: string;
    sourceHash?: string;
    documentId: string;
    restoredAt: number;
  };
  reviewedBy?: Id<'members'>;
  reviewDueAt?: number;
  supersededBy?: Id<'docs'>;
  metadataVersion?: number;
  revisionMaintenanceAt?: number;
  font?: 'sans' | 'serif';
  _id: Id<'docs'>;
};
type RevisionPage = {
  page: Array<
    {
      _creationTime: number;
      workspaceId: Id<'workspaces'>;
      createdBy: Id<'members'>;
      kind?: 'status' | 'created' | 'edit' | 'restore';
      updatedAt?: number;
      createdAt: number;
      revision: number;
      docId: Id<'docs'>;
      restoredFrom?: number;
      protected?: boolean;
      reason?: string;
      _id: Id<'docRevisions'>;
    } & { excerpt: string; blockCount: number; createdByLabel: string; markdown?: string; blocks?: any }
  >;
  isDone: boolean;
  continueCursor: string;
  pageStatus?: null;
  splitCursor?: null;
};
type ExportResult = {
  doc: Doc<'docs'>;
  markdown: string;
  blocks: Array<unknown>;
  revision: number;
  baseVersion: number;
  links: Array<DocReference>;
  linksComplete: boolean;
  attachments: Array<Doc<'docMedia'>>;
  relationships: {
    parentId?: Id<'docs'>;
    parent: null | DocReference;
    children: Array<DocReference>;
    successor: null | DocReference;
    backlinks: Array<DocReference>;
    childrenComplete: boolean;
    backlinksComplete: boolean;
  };
  attachmentCoverage: { binaryFilesIncluded: false; referencesComplete: true };
};
type ImportResult = { docId: Id<'docs'>; changed: boolean; revision: number; baseVersion: number };
type PresenceKey = { kty: 'EC'; crv: 'P-256'; x: string; y: string };
type WorkspaceChoice = {
  id: string;
  name: string;
  products: Array<{ id: string; name: string; slug: string; linkedElsewhere: boolean }>;
};
type Enabled = { productId: string; slug: string; publicUrl: string; notice: null | string };
export type FormField = { propertyId: string; label: string; help: string; required: boolean };
type Query<A extends Record<string, unknown>, R> = FunctionReference<'query', 'public', A, R>;
type Mutation<A extends Record<string, unknown>, R> = FunctionReference<'mutation', 'public', A, R>;
type Action<A extends Record<string, unknown>, R> = FunctionReference<'action', 'public', A, R>;

/** The kinds of change a person allows, is asked about, or turns off for each AI connection (krnl-mcp groups.rs). */
export type PermissionGroup =
  | 'issues'
  | 'docs'
  | 'chat'
  | 'databases'
  | 'boards'
  | 'pages'
  | 'handoffs'
  | 'workspace'
  | 'agents'
  | 'delete';
export type PermissionSetting = 'allow' | 'ask' | 'off';
/** Where a space comes from: the person's own, a team they are in, or one that shares projects with them. */
export type SpaceKind = 'personal' | 'team' | 'shared';

/** What a project can be shared at: chat, issues, docs and boards together. */
export type ShareLevel = 'view' | 'comment' | 'edit';
/** A level as it is read back: `custom` when the four areas differ. */
export type ShareWord = 'none' | ShareLevel | 'custom';
/** Whether they see the project's agents, and may start them. */
export type AgentsWord = 'none' | 'view' | 'start';
type ShareCode = {
  codeId: Id<'roomCodes'>;
  code: string;
  /** The page of this server that takes the code. */
  path: string;
  level: ShareWord;
  agents: AgentsWord;
  expiresAt?: number;
  email?: string;
};
/** What a member had in the whole workspace before they were made a guest, and how many projects they keep. */
export type LostAccess = { access: ShareWord; codes: number; projects: number };

type Rpc = {
  'aboutMe:get': Query<Record<string, never>, AboutMe>;
  // Null unless this member shares their page with the workspace they are a member of.
  'aboutMe:ofMember': Query<
    { memberId: Id<'members'> },
    null | { name: string; lines: Array<{ text: string; confirmedAt: number; old: boolean }> }
  >;
  // The teammates who share theirs with this workspace and have something on it, by name.
  'aboutMe:shared': Query<{ workspaceId: Id<'workspaces'> }, Array<{ memberId: Id<'members'>; name: string }>>;
  'aboutMe:history': Query<
    { paginationOpts: { id?: number; endCursor?: null | string; cursor: null | string; numItems: number } },
    { page: AboutChange[]; isDone: boolean; continueCursor: string }
  >;
  // `line` names the line to replace, remove or confirm. The answer names the line as it is now.
  'aboutMe:change': Mutation<
    { change: 'add' | 'replace' | 'remove' | 'confirm'; line?: string; text?: string },
    { line: string | null }
  >;
  'aboutMe:undo': Mutation<{ id: Id<'aboutChanges'> }, null>;
  'aboutMe:decide': Mutation<{ id: Id<'aboutChanges'>; approve: boolean }, null>;
  'aboutMe:setMode': Mutation<{ mode: AboutMode }, null>;
  'aboutMe:share': Mutation<{ workspaceId: Id<'workspaces'>; shared: boolean }, null>;
  // Forgets settled changes and keeps the page. Returns how many went.
  'aboutMe:clearHistory': Mutation<Record<string, never>, number>;
  // The text the caller's AIs get from the brief tool.
  'brief:read': Query<{ workspaceId: Id<'workspaces'>; projectId?: Id<'projects'> }, null | { text: string }>;
  // A null project lists the decisions about the whole workspace.
  'decisions:list': Query<
    { workspaceId: Id<'workspaces'>; projectId: Id<'projects'> | null; replaced?: boolean },
    DecisionList
  >;
  'decisions:create': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      what: string;
      why: string;
      projectId?: Id<'projects'>;
      // An issue key, the id of an issue, page or message, or the name of a conversation.
      source?: string;
      decidedBy?: string;
      replaces?: Id<'docs'>;
    },
    Id<'docs'>
  >;
  // Changing `why` needs the revision it was read at.
  'decisions:update': Action<
    { id: Id<'docs'>; what?: string; why?: string; decidedBy?: string; revision?: number },
    null
  >;
  // Null makes a replaced decision stand again.
  'decisions:replace': Mutation<{ id: Id<'docs'>; by: Id<'docs'> | null }, null>;
  // Archives its page.
  'decisions:remove': Mutation<{ id: Id<'docs'> }, null>;
  'appearance:get': Query<
    { workspaceId: Id<'workspaces'> },
    {
      personal: AppearanceChoice | null;
      workspace: AppearanceChoice | null;
      canSave: boolean;
      // What a maker added to the themes above. It comes apart from them, as an app from before the maker refuses a theme with it.
      own?: { personal: Own | null; workspace: Own | null };
    } | null
  >;
  'appearance:setPersonal': Mutation<{ value: AppearanceChoice<ThemeInput> | null }, null>;
  'appearance:setWorkspace': Mutation<{ workspaceId: Id<'workspaces'>; value: AppearanceChoice<ThemeInput> | null }, null>;
  'appearance:list': Query<Record<string, never>, Theme[]>;
  'appearance:save': Mutation<{ value: ThemeInput }, null>;
  'appearance:remove': Mutation<{ themeId: string }, null>;
  // `list`, with what their maker added.
  'appearance:library': Query<Record<string, never>, Theme[]>;
  // A JPEG in base64, already small and with nothing hidden in it. No other kind is taken.
  'appearance:addPicture': Mutation<{ workspaceId: Id<'workspaces'>; data: string }, { file: string; hash: string }>;
  // Refused when it is gone, and in the same words when it is not this person's to see.
  'appearance:picture': Action<{ file: string }, { data: string }>;
  // Null for a guest.
  'appearance:offers': Query<{ workspaceId: Id<'workspaces'> }, Array<{ theme: Theme; by: Id<'members'> }> | null>;
  'appearance:offer': Mutation<{ workspaceId: Id<'workspaces'>; value: Theme }, null>;
  'appearance:withdraw': Mutation<{ workspaceId: Id<'workspaces'>; themeId: string }, null>;
  'accountDeletion:preview': Query<
    Record<string, never>,
    null | {
      email: string;
      blockers: Array<{ workspaceId: Id<'workspaces'>; name: string }>;
      alone: Array<{ workspaceId: Id<'workspaces'>; name: string }>;
      deletion: undefined | { at: number };
    }
  >;
  'accountDeletion:schedule': Mutation<{ confirm: string }, { at: number }>;
  'accountDeletion:cancel': Mutation<Record<string, never>, null>;
  'agentLive:feed': Query<
    { project?: string; maxText?: number; token: string; agent: string; since: number },
    Array<{
      kind: 'status' | 'note' | 'question' | 'result' | 'system';
      at: string;
      where: string;
      thread: Id<'messages'>;
      needsReply: undefined | true;
      resolved: undefined | true;
      replies: undefined | number;
      mentions?: Array<string>;
      id: Id<'messages'>;
      by: undefined | string;
      text: string;
    }>
  >;
  'agentLive:runnerWatch': Query<
    { agents?: Array<string>; token: string; agent: string; device: string },
    { queued: Array<{ id: Id<'runs'>; expiresAt: number }>; cancelled: Array<Id<'runs'>>; update: null | number }
  >;
  'agentLive:sessionPush': Query<
    { token: string; agent: string; session: string; since: number },
    Array<{
      issueId?: Id<'issues'>;
      messageId?: Id<'messages'>;
      preview?: string;
      id: Id<'notifications'>;
      at: number;
      kind:
        | 'errors'
        | 'comment'
        | 'question'
        | 'stale'
        | 'mention'
        | 'reply'
        | 'assigned'
        | 'run'
        | 'form_response'
        | 'workspace'
        | 'rules';
      title: string;
    }>
  >;
  'agents:createAgent': Mutation<
    { instructions?: string; workspaceId: Id<'workspaces'>; name: string; hostId: Id<'members'> },
    Id<'members'>
  >;
  'agents:updateAgent': Mutation<
    {
      instructions?: string;
      hostId?: Id<'members'>;
      memberId: Id<'members'>;
      authority?: { requestId: string; expectedHostId: Id<'members'> };
    },
    null
  >;
  'agents:requestKitUpdate': Mutation<{ memberId: Id<'members'> }, null>;
  'agents:archiveAgent': Mutation<{ memberId: Id<'members'> }, null>;
  'agents:restoreAgent': Mutation<{ memberId: Id<'members'> }, null>;
  'agents:archived': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{ runsAs?: string; by?: string; id: Id<'members'>; name: string; archivedAt: number }>
  >;
  'agents:archivedNames': Query<{ workspaceId: Id<'workspaces'> }, Array<{ id: Id<'members'>; name: string }>>;
  'attachments:limits': Query<Record<string, never>, { maxBytes: number; filesAtOnce: number }>;
  'attachments:issueFiles': Query<{ issueId: Id<'issues'> }, IssueFile[]>;
  'attachments:attachToIssue': Mutation<{ issueId: Id<'issues'>; files: FileArg[] }, null>;
  'attachments:removeFromIssue': Mutation<{ issueId: Id<'issues'>; storageId: Id<'_storage'> }, null>;
  'attachments:removeFromMessage': Mutation<{ messageId: Id<'messages'>; storageId: Id<'_storage'> }, null>;
  /** What this person's AI connections ask to do. Anything named here is something the person may open. */
  'approvals:list': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      _id: Id<'runRequests'>;
      _creationTime: number;
      asker: string;
      action: string;
      /** What the action does, after "wants to". */
      does: string;
      group: PermissionGroup;
      groupName: string;
      /** What the call names, by id. An id it holds that is not here is of something the reader may not see, or past the first fifty. */
      about: Array<{ id: string; title: string; place?: string; path?: string }>;
      /** What the call's own words for things stand for: `me`, a property of its database, a card or an arrow of its board. */
      names: Record<string, string>;
      /** The call's own arguments. Long text is cut and says so. */
      args: Record<string, unknown>;
      expiresAt: number;
    }>
  >;
  /** Once and always make the stored call now, always after allowing its group on that connection. */
  'approvals:decide': Action<
    { requestId: Id<'runRequests'>; decision: 'once' | 'always' | 'no' },
    { status: 'done' | 'refused' } | { status: 'failed'; message: string }
  >;
  'archive:setMany': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      targets: Array<
        | { id: Id<'docs'>; kind: 'doc' }
        | { id: Id<'databases'>; kind: 'database' }
        | { id: Id<'boards'>; kind: 'board' }
        | { id: Id<'channels'>; kind: 'channel' }
        | { id: Id<'projects'>; kind: 'project' }
      >;
      archived: boolean;
    },
    { done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'boardComments:list': Query<
    { boardId: Id<'boards'> },
    null | { threads: Array<BoardThread>; truncated: boolean; canComment: boolean }
  >;
  'boardComments:add': Mutation<{ body: string; boardId: Id<'boards'>; cardId: string }, Id<'boardComments'>>;
  'boardComments:reply': Mutation<{ body: string; threadId: Id<'boardComments'> }, Id<'boardComments'>>;
  'boardComments:resolve': Mutation<{ resolved: boolean; threadId: Id<'boardComments'> }, null>;
  'boardComments:remove': Mutation<{ commentId: Id<'boardComments'> }, null>;
  'boards:list': Query<
    { projectId?: Id<'projects'>; workspaceId: Id<'workspaces'> },
    null | {
      boards: Array<{
        _id: Id<'boards'>;
        key: string;
        folderId: undefined | Id<'folders'>;
        name: string;
        theme: string;
        updatedAt: number;
        updatedBy: string;
        cards: number;
        preview: Array<BoardPreviewBox>;
      }>;
      canEdit: boolean;
    }
  >;
  'boards:archived': Query<
    { projectId?: Id<'projects'>; workspaceId: Id<'workspaces'> },
    Array<{ _id: Id<'boards'>; name: string; updatedAt: number; createdBy: Id<'members'>; canEdit: boolean }>
  >;
  'boards:create': Mutation<
    {
      name?: string;
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'>;
      board?: string;
      workspaceId: Id<'workspaces'>;
    },
    Id<'boards'>
  >;
  'boards:load': Query<
    { boardId: Id<'boards'> },
    null | {
      _id: Id<'boards'>;
      name: string;
      theme: string;
      projectId: undefined | Id<'projects'>;
      board: string;
      snapshotAt: number;
      canEdit: boolean;
      me: Id<'members'>;
    }
  >;
  'boards:history': Query<
    { at: number; boardId: Id<'boards'> },
    Array<{ _creationTime: number; hid: string; by: Id<'members'>; label: string; op: string; inv: string }>
  >;
  'boards:ops': Query<
    { after: number; boardId: Id<'boards'> },
    Array<{
      _id: Id<'boardOps'>;
      _creationTime: number;
      label: string;
      by: Id<'members'>;
      hid: string;
      op: string;
      inv: string;
    }>
  >;
  'boards:appendOps': Mutation<
    { boardId: Id<'boards'>; ops: Array<{ label: string; hid: string; op: string; inv: string }> },
    null
  >;
  'boards:saveSnapshot': Mutation<{ at: number; board: string; boardId: Id<'boards'> }, null>;
  'boards:update': Mutation<{ name?: string; archived?: boolean; boardId: Id<'boards'> }, null>;
  'boards:uploadUrl': Mutation<{ boardId: Id<'boards'> }, string>;
  'boards:addMedia': Mutation<{ name: string; storageId: Id<'_storage'>; boardId: Id<'boards'> }, null | string>;
  'boards:media': Query<{ boardId: Id<'boards'> }, { [key: string]: string }>;
  'channels:create': Mutation<
    {
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'>;
      topic?: string;
      workspaceId: Id<'workspaces'>;
      name: string;
    },
    Id<'channels'>
  >;
  'channels:update': Mutation<{ name?: string; topic?: string; channelId: Id<'channels'> }, null>;
  'channels:remove': Mutation<{ channelId: Id<'channels'>; confirm: string }, null>;
  'channels:setArchived': Mutation<{ archived: boolean; channelId: Id<'channels'> }, null>;
  'channels:archived': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{ _id: Id<'channels'>; name: string; projectId: undefined | Id<'projects'>; archivedAt: number }>
  >;
  'databaseExport:archivePage': Query<
    { cursor?: string; databaseId: Id<'databases'> },
    {
      database:
        | undefined
        | {
            properties: Array<Property>;
            _id: Id<'databases'>;
            _creationTime: number;
            projectId?: Id<'projects'>;
            folderId?: Id<'folders'>;
            icon?: string;
            storedComputed?: Array<string>;
            computedLeases?: Array<{ propertyId: string; expiresAt: number }>;
            timeRefreshAt?: number;
            computedRelations?: Array<string>;
            defaultTemplateId?: Id<'databaseTemplates'>;
            watchers?: Array<Id<'members'>>;
            conversion?: {
              propertyId: string;
              cursor: null | string;
              batchId: string;
              target: {
                settings?: any;
                id: string;
                type:
                  | 'number'
                  | 'title'
                  | 'text'
                  | 'select'
                  | 'multi_select'
                  | 'status'
                  | 'date'
                  | 'person'
                  | 'checkbox'
                  | 'url'
                  | 'email'
                  | 'phone'
                  | 'files'
                  | 'created_time'
                  | 'created_by'
                  | 'edited_time'
                  | 'edited_by'
                  | 'unique_id'
                  | 'relation'
                  | 'rollup'
                  | 'formula';
                name: string;
              };
            };
            workspaceId: Id<'workspaces'>;
            name: string;
            description: string;
            rowCount: number;
            nextSequence: number;
            createdBy: Id<'members'>;
            archived: boolean;
          };
      views:
        | undefined
        | Array<{
            config: any;
            _id: Id<'databaseViews'>;
            _creationTime: number;
            createdBy?: Id<'members'>;
            visibility?: 'shared' | 'personal';
            databaseId: Id<'databases'>;
            type: 'table' | 'board' | 'list' | 'gallery' | 'calendar' | 'timeline';
            workspaceId: Id<'workspaces'>;
            name: string;
            order: number;
          }>;
      rows: Array<{
        values: { [key: string]: unknown };
        computedErrors: undefined;
        page: null | {
          metadata: Doc<'docs'>;
          revision: number;
          baseVersion: number;
          blocks: Array<unknown>;
          markdown: string;
          attachments: Array<Doc<'docMedia'>>;
          attachmentsComplete: boolean;
        };
        comments: Array<Doc<'databaseComments'>>;
        commentsComplete: boolean;
        _id: Id<'databaseRows'>;
        _creationTime: number;
        pageId?: Id<'docs'>;
        parentId?: Id<'databaseRows'>;
        ancestors?: Array<Id<'databaseRows'>>;
        hierarchyOrder?: Array<number>;
        pendingConversion?: { propertyId: string; batchId: string; searchText: string; value: any };
        databaseId: Id<'databases'>;
        workspaceId: Id<'workspaces'>;
        order: number;
        createdBy: Id<'members'>;
        archived: boolean;
        editedBy: Id<'members'>;
        editedAt: number;
        sequence: number;
        searchText: string;
      }>;
      cursor: null | string;
    }
  >;
  'databaseExport:archiveDetails': Query<
    { cursor?: string; databaseId: Id<'databases'>; rowId: Id<'databaseRows'>; resource: 'comments' | 'attachments' },
    | {
        page: Array<Doc<'databaseComments'>>;
        isDone: boolean;
        continueCursor: string;
        splitCursor?: null | string;
        pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
      }
    | {
        page: Array<Doc<'docMedia'>>;
        isDone: boolean;
        continueCursor: string;
        splitCursor?: null | string;
        pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
      }
  >;
  'databaseForms:list': Query<
    { databaseId: Id<'databases'> },
    Array<{
      defaults: any;
      _id: Id<'databaseForms'>;
      _creationTime: number;
      redirect?: string;
      dailyLimit?: number;
      tokenHash?: string;
      token?: string;
      publishedBy?: Id<'members'>;
      databaseId: Id<'databases'>;
      fields: Array<{ required: boolean; propertyId: string; label: string; help: string }>;
      workspaceId: Id<'workspaces'>;
      name: string;
      thankYou: string;
      enabled: boolean;
      actorId: Id<'members'>;
    }>
  >;
  'databaseForms:save': Mutation<
    {
      redirect?: string;
      dailyLimit?: number;
      formId?: Id<'databaseForms'>;
      databaseId: Id<'databases'>;
      fields: Array<{ required: boolean; propertyId: string; label: string; help: string }>;
      name: string;
      defaults: any;
      thankYou: string;
    },
    Id<'databaseForms'>
  >;
  'databaseForms:publish': Mutation<
    { regenerate?: boolean; databaseId: Id<'databases'>; enabled: boolean; formId: Id<'databaseForms'> },
    null
  >;
  'databaseForms:remove': Mutation<{ databaseId: Id<'databases'>; formId: Id<'databaseForms'> }, null>;
  'databaseForms:watch': Mutation<{ databaseId: Id<'databases'>; watching: boolean }, null>;
  'databaseForms:watching': Query<{ databaseId: Id<'databases'> }, boolean>;
  'databaseFormulas:preview': Query<
    {
      propertyId: string;
      databaseId: Id<'databases'>;
      name: string;
      expression: string;
      resultType: 'number' | 'text' | 'date' | 'checkbox';
    },
    | { error: string; rows: Array<never> }
    | {
        rows: Array<{
          id: string;
          title: string;
          value: null | string | number | boolean | Array<string> | { start: string; end?: string; timeZone?: string };
          error: undefined | string;
        }>;
        error?: undefined;
      }
  >;
  'databaseImports:start': Mutation<
    {
      headers?: Array<string>;
      keyProperty?: string;
      databaseId: Id<'databases'>;
      batchId: string;
      total: number;
      columns: Array<null | string>;
      newProperties: Array<{
        settings?: any;
        id: string;
        type:
          | 'number'
          | 'title'
          | 'text'
          | 'select'
          | 'multi_select'
          | 'status'
          | 'date'
          | 'person'
          | 'checkbox'
          | 'url'
          | 'email'
          | 'phone'
          | 'files'
          | 'created_time'
          | 'created_by'
          | 'edited_time'
          | 'edited_by'
          | 'unique_id'
          | 'relation'
          | 'rollup'
          | 'formula';
        name: string;
      }>;
    },
    Id<'databaseImports'>
  >;
  'databaseImports:addChunk': Mutation<
    { importId: Id<'databaseImports'>; offset: number; records: Array<Array<string>> },
    { received: number }
  >;
  'databaseImports:run': Mutation<{ importId: Id<'databaseImports'> }, null>;
  'databaseImports:get': Query<
    { importId: Id<'databaseImports'> },
    {
      _id: Id<'databaseImports'>;
      _creationTime: number;
      sourceNeeded?: number;
      headers?: Array<string>;
      keyProperty?: string;
      message?: string;
      finishedAt?: number;
      databaseId: Id<'databases'>;
      workspaceId: Id<'workspaces'>;
      batchId: string;
      status: 'done' | 'uploading' | 'checking' | 'writing' | 'failed';
      createdBy: Id<'members'>;
      done: number;
      total: number;
      updated: number;
      received: number;
      columns: Array<null | string>;
      added: number;
      errors: Array<{ row: number; message: string }>;
      errorCount: number;
      startedAt: number;
    }
  >;
  'databaseImports:latest': Query<
    { databaseId: Id<'databases'> },
    null | {
      _id: Id<'databaseImports'>;
      _creationTime: number;
      sourceNeeded?: number;
      headers?: Array<string>;
      keyProperty?: string;
      message?: string;
      finishedAt?: number;
      databaseId: Id<'databases'>;
      workspaceId: Id<'workspaces'>;
      batchId: string;
      status: 'done' | 'uploading' | 'checking' | 'writing' | 'failed';
      createdBy: Id<'members'>;
      done: number;
      total: number;
      updated: number;
      received: number;
      columns: Array<null | string>;
      added: number;
      errors: Array<{ row: number; message: string }>;
      errorCount: number;
      startedAt: number;
    }
  >;
  'databaseImports:cancel': Mutation<{ importId: Id<'databaseImports'> }, null>;
  'databaseLinked:picker': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{ database: Doc<'databases'>; views: Array<Doc<'databaseViews'>> }>
  >;
  'databaseLinked:open': Query<
    { databaseId: Id<'databases'>; config: any; docId: Id<'docs'>; viewId: Id<'databaseViews'> },
    any
  >;
  'databasePages:comments': Query<
    { cursor?: string; databaseId: Id<'databases'>; rowId: Id<'databaseRows'> },
    {
      page: Array<{
        author: string;
        canRemove: boolean;
        _id: Id<'databaseComments'>;
        _creationTime: number;
        databaseId: Id<'databases'>;
        workspaceId: Id<'workspaces'>;
        by: Id<'members'>;
        rowId: Id<'databaseRows'>;
        body: string;
      }>;
      isDone: boolean;
      continueCursor: string;
      splitCursor?: null | string;
      pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
    }
  >;
  'databasePages:comment': Mutation<
    { databaseId: Id<'databases'>; rowId: Id<'databaseRows'>; body: string },
    Id<'databaseComments'>
  >;
  'databasePages:removeComment': Mutation<{ commentId: Id<'databaseComments'> }, null>;
  'databaseRelations:targets': Query<
    { databaseId: Id<'databases'> },
    Array<{ id: Id<'databases'>; name: string; properties: Array<Property> }>
  >;
  'databaseRelations:pick': Query<
    { search?: string; cursor?: string; databaseId: Id<'databases'> },
    { rows: Array<{ id: string; title: string }>; cursor: null | string }
  >;
  'databaseRowCopies:duplicate': Mutation<
    { databaseId: Id<'databases'>; rowIds: Array<Id<'databaseRows'>> },
    {
      ids: Array<Id<'databaseRows'>>;
      batchId: `${string}-${string}-${string}-${string}-${string}`;
      done: number;
      skipped: Array<{ id: string; reason: string }>;
    }
  >;
  'databaseSheets:load': Action<
    { tab?: string; tabsOnly?: boolean; link: string; databaseId: Id<'databases'> },
    { id: string; gid: string; csv?: string; tabs?: Array<{ gid: string; name: string }>; note?: string }
  >;
  'databaseSubitems:setParent': Mutation<
    { databaseId: Id<'databases'>; rowId: Id<'databaseRows'>; parentId: null | Id<'databaseRows'> },
    { batchId: `${string}-${string}-${string}-${string}-${string}` }
  >;
  'databaseSubitems:add': Mutation<
    { databaseId: Id<'databases'>; rowId: Id<'databaseRows'> },
    { ids: Array<Id<'databaseRows'>>; batchId: string; added: number; updated: number }
  >;
  'databaseTemplates:list': Query<
    { databaseId: Id<'databases'> },
    Array<{
      values: any;
      _id: Id<'databaseTemplates'>;
      _creationTime: number;
      pageId?: Id<'docs'>;
      databaseId: Id<'databases'>;
      workspaceId: Id<'workspaces'>;
      name: string;
      order: number;
    }>
  >;
  'databaseTemplates:save': Mutation<
    { templateId?: Id<'databaseTemplates'>; databaseId: Id<'databases'>; name: string; values: any },
    Id<'databaseTemplates'>
  >;
  'databaseTemplates:configure': Mutation<
    { order?: Array<Id<'databaseTemplates'>>; defaultId?: null | Id<'databaseTemplates'>; databaseId: Id<'databases'> },
    null
  >;
  'databaseTemplates:duplicate': Mutation<
    { databaseId: Id<'databases'>; templateId: Id<'databaseTemplates'> },
    Id<'databaseTemplates'>
  >;
  'databaseTemplates:remove': Mutation<{ databaseId: Id<'databases'>; templateId: Id<'databaseTemplates'> }, null>;
  'databases:list': Query<
    { projectId?: Id<'projects'>; workspaceId: Id<'workspaces'> },
    | Array<never>
    | Array<{
        properties: Array<Property>;
        _id: Id<'databases'>;
        _creationTime: number;
        projectId?: Id<'projects'>;
        folderId?: Id<'folders'>;
        icon?: string;
        storedComputed?: Array<string>;
        computedLeases?: Array<{ propertyId: string; expiresAt: number }>;
        timeRefreshAt?: number;
        computedRelations?: Array<string>;
        defaultTemplateId?: Id<'databaseTemplates'>;
        watchers?: Array<Id<'members'>>;
        conversion?: {
          propertyId: string;
          cursor: null | string;
          batchId: string;
          target: {
            settings?: any;
            id: string;
            type:
              | 'number'
              | 'title'
              | 'text'
              | 'select'
              | 'multi_select'
              | 'status'
              | 'date'
              | 'person'
              | 'checkbox'
              | 'url'
              | 'email'
              | 'phone'
              | 'files'
              | 'created_time'
              | 'created_by'
              | 'edited_time'
              | 'edited_by'
              | 'unique_id'
              | 'relation'
              | 'rollup'
              | 'formula';
            name: string;
          };
        };
        workspaceId: Id<'workspaces'>;
        name: string;
        description: string;
        rowCount: number;
        nextSequence: number;
        createdBy: Id<'members'>;
        archived: boolean;
      }>
  >;
  'databases:create': Mutation<
    {
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'>;
      properties?: Array<{
        settings?: any;
        id: string;
        type:
          | 'number'
          | 'title'
          | 'text'
          | 'select'
          | 'multi_select'
          | 'status'
          | 'date'
          | 'person'
          | 'checkbox'
          | 'url'
          | 'email'
          | 'phone'
          | 'files'
          | 'created_time'
          | 'created_by'
          | 'edited_time'
          | 'edited_by'
          | 'unique_id'
          | 'relation'
          | 'rollup'
          | 'formula';
        name: string;
      }>;
      workspaceId: Id<'workspaces'>;
      name: string;
    },
    Id<'databases'>
  >;
  'databases:get': Query<
    { databaseId: Id<'databases'> },
    {
      database: {
        properties: Array<Property>;
        _id: Id<'databases'>;
        _creationTime: number;
        projectId?: Id<'projects'>;
        folderId?: Id<'folders'>;
        icon?: string;
        storedComputed?: Array<string>;
        computedLeases?: Array<{ propertyId: string; expiresAt: number }>;
        timeRefreshAt?: number;
        computedRelations?: Array<string>;
        defaultTemplateId?: Id<'databaseTemplates'>;
        watchers?: Array<Id<'members'>>;
        conversion?: {
          propertyId: string;
          cursor: null | string;
          batchId: string;
          target: {
            settings?: any;
            id: string;
            type:
              | 'number'
              | 'title'
              | 'text'
              | 'select'
              | 'multi_select'
              | 'status'
              | 'date'
              | 'person'
              | 'checkbox'
              | 'url'
              | 'email'
              | 'phone'
              | 'files'
              | 'created_time'
              | 'created_by'
              | 'edited_time'
              | 'edited_by'
              | 'unique_id'
              | 'relation'
              | 'rollup'
              | 'formula';
            name: string;
          };
        };
        workspaceId: Id<'workspaces'>;
        name: string;
        description: string;
        rowCount: number;
        nextSequence: number;
        createdBy: Id<'members'>;
        archived: boolean;
      };
      memberId: Id<'members'>;
      views: Array<{
        config: any;
        _id: Id<'databaseViews'>;
        _creationTime: number;
        createdBy?: Id<'members'>;
        visibility?: 'shared' | 'personal';
        databaseId: Id<'databases'>;
        type: 'table' | 'board' | 'list' | 'gallery' | 'calendar' | 'timeline';
        workspaceId: Id<'workspaces'>;
        name: string;
        order: number;
      }>;
      canEdit: boolean;
      canComment: boolean;
    }
  >;
  'databases:view': Query<{ databaseId: Id<'databases'>; request: any }, ViewResult>;
  'databases:prepareView': Mutation<{ databaseId: Id<'databases'>; request: any }, null>;
  'databases:row': Query<{ databaseId: Id<'databases'>; rowId: Id<'databaseRows'> }, null | DatabaseRow>;
  'databases:ensurePage': Mutation<{ databaseId: Id<'databases'>; rowId: Id<'databaseRows'> }, Id<'docs'>>;
  'databases:rowsAdd': Mutation<
    { batchId?: string; keyProperty?: string; template?: string; databaseId: Id<'databases'>; rows: Array<any> },
    { ids: Array<Id<'databaseRows'>>; batchId: string; added: number; updated: number }
  >;
  'databases:rowsUpdate': Mutation<
    {
      batchId?: string;
      databaseId: Id<'databases'>;
      edits: Array<{
        order?: number;
        archived?: boolean;
        archiveChildren?: boolean;
        values: any;
        rowId: Id<'databaseRows'>;
      }>;
    },
    { batchId: string; changed: boolean }
  >;
  'databases:appendFiles': Mutation<
    {
      batchId?: string;
      propertyId: string;
      databaseId: Id<'databases'>;
      rowId: Id<'databaseRows'>;
      storageIds: Array<string>;
    },
    { batchId: string }
  >;
  'databases:saveView': Mutation<
    {
      visibility?: 'shared' | 'personal';
      viewId?: Id<'databaseViews'>;
      databaseId: Id<'databases'>;
      type: 'table' | 'board' | 'list' | 'gallery' | 'calendar' | 'timeline';
      name: string;
      config: any;
    },
    Id<'databaseViews'>
  >;
  'databases:optionUsage': Query<{ propertyId: string; databaseId: Id<'databases'> }, { [key: string]: number }>;
  'databases:properties': Mutation<
    {
      databaseId: Id<'databases'>;
      properties: Array<{
        settings?: any;
        id: string;
        type:
          | 'number'
          | 'title'
          | 'text'
          | 'select'
          | 'multi_select'
          | 'status'
          | 'date'
          | 'person'
          | 'checkbox'
          | 'url'
          | 'email'
          | 'phone'
          | 'files'
          | 'created_time'
          | 'created_by'
          | 'edited_time'
          | 'edited_by'
          | 'unique_id'
          | 'relation'
          | 'rollup'
          | 'formula';
        name: string;
      }>;
    },
    null
  >;
  'databases:convertProperty': Mutation<
    {
      cursor?: string;
      databaseId: Id<'databases'>;
      batchId: string;
      property: {
        settings?: any;
        id: string;
        type:
          | 'number'
          | 'title'
          | 'text'
          | 'select'
          | 'multi_select'
          | 'status'
          | 'date'
          | 'person'
          | 'checkbox'
          | 'url'
          | 'email'
          | 'phone'
          | 'files'
          | 'created_time'
          | 'created_by'
          | 'edited_time'
          | 'edited_by'
          | 'unique_id'
          | 'relation'
          | 'rollup'
          | 'formula';
        name: string;
      };
    },
    { cursor: null | string; cleared: number }
  >;
  'databases:cancelConversion': Mutation<{ databaseId: Id<'databases'> }, null>;
  'databases:history': Query<
    { cursor?: string; databaseId: Id<'databases'>; rowId: Id<'databaseRows'> },
    {
      page: Array<{
        author: string;
        batchRows: number;
        batchMore: boolean;
        _id: Id<'databaseChanges'>;
        _creationTime: number;
        undoDatabaseId?: Id<'databases'>;
        derived?: boolean;
        undoneBy?: string;
        undo?: boolean;
        pending?: boolean;
        kind?: 'created';
        at: number;
        propertyId: string;
        databaseId: Id<'databases'>;
        workspaceId: Id<'workspaces'>;
        by: Id<'members'>;
        rowId: Id<'databaseRows'>;
        batchId: string;
        before: any;
        after: any;
      }>;
      isDone: boolean;
      continueCursor: string;
      splitCursor?: null | string;
      pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
    }
  >;
  'databases:undo': Mutation<
    { cursor?: string; databaseId: Id<'databases'>; batchId: string; undoId: string },
    { cursor: null | string; restored: number; conflicts: number }
  >;
  'databases:changedRows': Query<
    { databaseId: Id<'databases'>; rowIds: Array<Id<'databaseRows'>>; request: any },
    {
      databaseState: {
        rowCount: number;
        conversion:
          | undefined
          | {
              propertyId: string;
              cursor: null | string;
              batchId: string;
              target: {
                settings?: any;
                id: string;
                type:
                  | 'number'
                  | 'title'
                  | 'text'
                  | 'select'
                  | 'multi_select'
                  | 'status'
                  | 'date'
                  | 'person'
                  | 'checkbox'
                  | 'url'
                  | 'email'
                  | 'phone'
                  | 'files'
                  | 'created_time'
                  | 'created_by'
                  | 'edited_time'
                  | 'edited_by'
                  | 'unique_id'
                  | 'relation'
                  | 'rollup'
                  | 'formula';
                name: string;
              };
            };
      };
      fingerprint?: string;
      rows: Array<DatabaseRow>;
      cursor: null | string;
      total: number;
      groups: Array<{
        value: null | string | number | boolean | Array<string> | { start: string; end?: string; timeZone?: string };
        count: number;
      }>;
      groupsTotal: number;
      groupsTruncated: boolean;
      aggregates: { [key: string]: null | number };
    }
  >;
  'databases:update': Mutation<
    { name?: string; icon?: string; description?: string; databaseId: Id<'databases'> },
    null
  >;
  'databases:deleteView': Mutation<{ databaseId: Id<'databases'>; viewId: Id<'databaseViews'> }, null>;
  'databases:open': Query<
    { databaseId: Id<'databases'> },
    {
      database: {
        properties: Array<Property>;
        _id: Id<'databases'>;
        _creationTime: number;
        projectId?: Id<'projects'>;
        folderId?: Id<'folders'>;
        icon?: string;
        storedComputed?: Array<string>;
        computedLeases?: Array<{ propertyId: string; expiresAt: number }>;
        timeRefreshAt?: number;
        computedRelations?: Array<string>;
        defaultTemplateId?: Id<'databaseTemplates'>;
        watchers?: Array<Id<'members'>>;
        conversion?: {
          propertyId: string;
          cursor: null | string;
          batchId: string;
          target: {
            settings?: any;
            id: string;
            type:
              | 'number'
              | 'title'
              | 'text'
              | 'select'
              | 'multi_select'
              | 'status'
              | 'date'
              | 'person'
              | 'checkbox'
              | 'url'
              | 'email'
              | 'phone'
              | 'files'
              | 'created_time'
              | 'created_by'
              | 'edited_time'
              | 'edited_by'
              | 'unique_id'
              | 'relation'
              | 'rollup'
              | 'formula';
            name: string;
          };
        };
        workspaceId: Id<'workspaces'>;
        name: string;
        description: string;
        rowCount: number;
        nextSequence: number;
        createdBy: Id<'members'>;
        archived: boolean;
      };
      memberId: Id<'members'>;
      views: Array<{
        config: any;
        _id: Id<'databaseViews'>;
        _creationTime: number;
        createdBy?: Id<'members'>;
        visibility?: 'shared' | 'personal';
        databaseId: Id<'databases'>;
        type: 'table' | 'board' | 'list' | 'gallery' | 'calendar' | 'timeline';
        workspaceId: Id<'workspaces'>;
        name: string;
        order: number;
      }>;
      request: ViewConfig & {
        today?: string;
        timeZone?: string;
        search?: string;
        cursor?: null | string;
        limit?: number;
        rowIds?: Array<string>;
        nested?: boolean;
        dateRange?: { propertyId: string; endPropertyId?: string; start: string; end: string };
        labels?: { [key: string]: { [key: string]: string } };
      };
      initial: ViewResult;
      canEdit: boolean;
      canComment: boolean;
    }
  >;
  'deleteForever:whatGoes': Query<
    {
      target:
        | { id: Id<'docs'>; kind: 'doc' }
        | { id: Id<'databases'>; kind: 'database' }
        | { id: Id<'databaseRows'>; kind: 'row' }
        | { id: Id<'boards'>; kind: 'board' }
        | { id: Id<'channels'>; kind: 'channel' }
        | { id: Id<'issues'>; kind: 'issue' }
        | { id: Id<'projects'>; kind: 'project' };
    },
    null | {
      links?: Array<{ name: null | string; productId: string; slug: null | string }>;
      refused?: string;
      deleting?: boolean;
      name: string;
      files: number;
      kind: string;
      goes: Array<{ count: number; words: string }>;
      more: boolean;
      pages: Array<string>;
      stays: Array<string>;
    }
  >;
  'deleteForever:remove': Mutation<
    {
      target:
        | { id: Id<'docs'>; kind: 'doc' }
        | { id: Id<'databases'>; kind: 'database' }
        | { id: Id<'databaseRows'>; kind: 'row' }
        | { id: Id<'boards'>; kind: 'board' }
        | { id: Id<'channels'>; kind: 'channel' }
        | { id: Id<'issues'>; kind: 'issue' }
        | { id: Id<'projects'>; kind: 'project' };
      confirm: string;
    },
    { done: boolean }
  >;
  'deleteForever:removeMany': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      targets: Array<
        | { id: Id<'docs'>; kind: 'doc' }
        | { id: Id<'databases'>; kind: 'database' }
        | { id: Id<'databaseRows'>; kind: 'row' }
        | { id: Id<'boards'>; kind: 'board' }
        | { id: Id<'channels'>; kind: 'channel' }
        | { id: Id<'issues'>; kind: 'issue' }
        | { id: Id<'projects'>; kind: 'project' }
      >;
      confirm: string;
    },
    { going: number; done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'deleteForever:whatGoesMany': Query<
    {
      workspaceId: Id<'workspaces'>;
      targets: Array<
        | { id: Id<'docs'>; kind: 'doc' }
        | { id: Id<'databases'>; kind: 'database' }
        | { id: Id<'databaseRows'>; kind: 'row' }
        | { id: Id<'boards'>; kind: 'board' }
        | { id: Id<'channels'>; kind: 'channel' }
        | { id: Id<'issues'>; kind: 'issue' }
        | { id: Id<'projects'>; kind: 'project' }
      >;
    },
    null | {
      items: Array<{ id: string; name: string; refused?: string }>;
      goes: Array<{ count: number; words: string }>;
      files: number;
      more: boolean;
    }
  >;
  'devmode:sites': Query<
    { projectId: Id<'projects'> },
    {
      sites: Array<{
        _id: Id<'sites'>;
        name: string;
        origins: Array<string>;
        folderId: undefined | Id<'folders'>;
        assigneeId: undefined | Id<'members'>;
        priority: undefined | number;
      }>;
      canManage: boolean;
    }
  >;
  'devmode:signing': Query<Record<string, never>, boolean>;
  'devmode:saveSite': Mutation<
    {
      folderId?: Id<'folders'>;
      priority?: number;
      assigneeId?: Id<'members'>;
      siteId?: Id<'sites'>;
      name: string;
      projectId: Id<'projects'>;
      origins: Array<string>;
    },
    Id<'sites'>
  >;
  'devmode:archiveSite': Mutation<{ siteId: Id<'sites'> }, null>;
  'devmode:connectInfo': Query<
    { origin: string; siteId: string },
    null | { siteId: Id<'sites'>; site: string; project: string; origin: string; allowed: boolean; member: string }
  >;
  'devmode:connect': Mutation<{ origin: string; siteId: Id<'sites'> }, string>;
  'devmode:issuePins': Query<
    { issueId: Id<'issues'> },
    {
      pins: Array<{
        _id: Id<'pins'>;
        site: string;
        url: string;
        route: string;
        label: string;
        browser: string;
        target: {
          name?: string;
          text?: string;
          role?: string;
          testId?: string;
          domId?: string;
          tag: string;
          css: Array<string>;
          rect: { x: number; y: number; w: number; h: number };
          point: { x: number; y: number };
        };
        page: {
          theme?: 'light' | 'dark';
          title: string;
          viewport: { w: number; h: number; dpr: number };
          scrollY: number;
          userAgent: string;
        };
        build: undefined | string;
        evidence: {
          console: Array<{ at: number; text: string; level: string }>;
          network: Array<{ at: number; status: number; url: string; method: string; ms: number }>;
          steps: Array<{ at: number; label: string; kind: string }>;
        };
        by: string;
        at: number;
      }>;
      shots: Array<{ role: 'page' | 'element'; url: string; name: string }>;
    }
  >;
  'docs:list': Query<
    { projectId?: Id<'projects'>; archived?: boolean; workspaceId: Id<'workspaces'> },
    null | {
      docs: Array<{
        _id: Id<'docs'>;
        _creationTime: number;
        projectId: undefined | Id<'projects'>;
        parentId: undefined | Id<'docs'>;
        folderId: undefined | Id<'folders'>;
        title: string;
        icon: undefined | string;
        updatedAt: number;
        updatedBy: { name: string; kind: 'human' | 'agent' };
        createdBy: Id<'members'>;
        docType?: Doc<'docs'>['docType'];
      }>;
      canEdit: boolean;
    }
  >;
  'docs:mentionable': Query<
    { docId: Id<'docs'> },
    Array<{ id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string }>
  >;
  'docs:get': Query<{ docId: Id<'docs'> }, null | { doc: Doc<'docs'>; canEdit: boolean; canComment: boolean }>;
  'docs:create': Mutation<
    {
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'>;
      title?: string;
      parentId?: Id<'docs'>;
      workspaceId: Id<'workspaces'>;
    },
    Id<'docs'>
  >;
  'docs:update': Mutation<
    {
      icon?: null | string;
      title?: string;
      archived?: boolean;
      font?: 'sans' | 'serif' | 'default';
      docId: Id<'docs'>;
    },
    null
  >;
  'docs:revisions': Query<{ docId: Id<'docs'> }, Array<Doc<'docRevisions'> & { markdown: string }>>;
  'docs:revision': Query<{ revision: number; docId: Id<'docs'> }, null | (Doc<'docRevisions'> & { markdown: string })>;
  'docs:write': Action<
    {
      mode?: 'replace' | 'append';
      markdown?: string;
      blocks?: Array<any>;
      reason?: string;
      expectedRevision?: number;
      baseVersion?: number;
      docId: Id<'docs'>;
    },
    { revision: number; baseVersion: number; markdown: string; blocks: Array<unknown> }
  >;
  'docs:restore': Action<
    { expectedRevision?: number; baseVersion?: number; revision: number; docId: Id<'docs'> },
    { revision: number; baseVersion: number; markdown: string; blocks: Array<unknown> }
  >;
  'exports:plan': Query<{ workspaceId: Id<'workspaces'> }, ExportPlan>;
  'exports:page': Query<
    { stageMessages?: boolean; workspaceId: Id<'workspaces'>; cursor: null | string; table: string },
    ExportPage
  >;
  'exports:fileLinks': Query<
    { workspaceId: Id<'workspaces'>; storageIds: Array<Id<'_storage'>> },
    Array<{ storageId: string; url: null | string; name?: string; size?: number; contentType?: string }>
  >;
  'exports:personalPlan': Query<Record<string, never>, ExportPlan>;
  'exports:personalPage': Query<{ stageMessages?: boolean; cursor: null | string; table: string }, ExportPage>;
  'filesAccess:read': Query<{ storageId: Id<'_storage'> }, FileLink | null>;
  'filesAccess:list': Query<{ docId: Id<'docs'> }, FileLink[]>;
  'filesAccess:detach': Mutation<{ storageId: Id<'_storage'>; docId: Id<'docs'> }, null>;
  'filesAccess:attach': Mutation<FileArg & { docId: Id<'docs'> }, FileLink>;
  'filesAccess:copy': Mutation<{ storageId: Id<'_storage'>; docId: Id<'docs'> }, Id<'_storage'>>;
  'filesAccess:copyBatch': Mutation<{ docId: Id<'docs'>; storageIds: Array<Id<'_storage'>> }, Array<Id<'_storage'>>>;
  'folders:create': Mutation<{ parentId?: Id<'folders'>; name: string; projectId: Id<'projects'> }, Id<'folders'>>;
  'folders:rename': Mutation<{ name: string; folderId: Id<'folders'> }, null>;
  'folders:move': Mutation<{ before?: Id<'folders'>; folderId: Id<'folders'>; parentId: null | Id<'folders'> }, null>;
  'folders:setAccess': Mutation<{ members: null | Array<Id<'members'>>; folderId: Id<'folders'> }, null>;
  'folders:remove': Mutation<{ folderId: Id<'folders'> }, { moved: number }>;
  'folders:file': Mutation<
    { id: string; folderId: null | Id<'folders'>; kind: 'board' | 'issue' | 'doc' | 'database' | 'channel' },
    null
  >;
  'folders:fileMany': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      folderId: null | Id<'folders'>;
      items: Array<{ id: string; kind: 'board' | 'issue' | 'doc' | 'database' | 'channel' }>;
    },
    { done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'folders:contents': Query<
    { projectId: Id<'projects'> },
    null | Array<{
      icon?: string;
      status?: string;
      rowCount?: number;
      updatedAt?: number;
      key?: string;
      docType?: string;
      id: string;
      folderId: Id<'folders'>;
      title: string;
      kind: 'board' | 'issue' | 'doc' | 'database' | 'channel';
    }>
  >;
  'folders:audience': Query<
    { folderId: Id<'folders'> },
    null | {
      folder: Doc<'folders'>;
      inherited: boolean;
      people: Array<{
        _id: Id<'members'>;
        name: string;
        kind: 'human' | 'agent';
        role: string;
        avatarUrl?: string;
        always: boolean;
        chosen: boolean;
        ownerId?: Id<'members'>;
        ownerName?: string;
        archived?: boolean;
      }>;
    }
  >;
  'github:forProject': Query<
    { projectId: Id<'projects'> },
    null | {
      configured: boolean;
      canManage: boolean;
      repos: Array<{
        _id: Id<'githubRepos'>;
        fullName: string;
        defaultBranch: string;
        private: boolean;
        automation: boolean;
      }>;
      installations: Array<{ installationId: number; account: string; accountType: string; suspended: boolean }>;
      installed: boolean;
      noRepository: boolean;
      strays: Array<{
        _id: Id<'githubStrays'>;
        installationId: number;
        repoId: number;
        repo: string;
        number: number;
        url: string;
        key: string;
      }>;
    }
  >;
  'github:connectUrl': Mutation<{ projectId: Id<'projects'> }, string>;
  'github:availableRepos': Action<
    { projectId: Id<'projects'> },
    Array<{
      installationId: number;
      account: string;
      repoId: number;
      fullName: string;
      private: boolean;
      linked: boolean;
    }>
  >;
  'github:linkRepo': Action<{ projectId: Id<'projects'>; installationId: number; repoId: number }, Id<'githubRepos'>>;
  'github:unlinkRepo': Mutation<{ id: Id<'githubRepos'> }, null>;
  'github:setAutomation': Mutation<{ id: Id<'githubRepos'>; automation: boolean }, null>;
  'github:setNoRepository': Mutation<{ projectId: Id<'projects'>; noRepository: boolean }, null>;
  'github:dismissStray': Mutation<{ id: Id<'githubStrays'> }, null>;
  'github:proposals': Query<
    { projectId: Id<'projects'> },
    null | {
      canAccept: boolean;
      rows: Array<{
        _id: Id<'githubProposals'>;
        repo: string;
        number: number;
        url: string;
        title: string;
        author: undefined | string;
        mergedAt: number;
        issueId: Id<'issues'>;
        key: string;
        issueTitle: string;
        status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
        to: 'in_review' | 'done';
      }>;
    }
  >;
  'github:acceptProposals': Mutation<{ ids: Array<Id<'githubProposals'>> }, number>;
  'github:dismissProposals': Mutation<{ ids: Array<Id<'githubProposals'>> }, number>;
  'github:importIssues': Action<{ id: Id<'githubRepos'> }, { created: number; skipped: number; more: boolean }>;
  'github:issueLinks': Query<
    { issueId: Id<'issues'> },
    Array<{
      _id: Id<'githubLinks'>;
      kind: 'commit' | 'pull' | 'issue';
      repo: string;
      number: undefined | number;
      sha: undefined | string;
      title: string;
      url: string;
      author: undefined | string;
      state: undefined | 'open' | 'draft' | 'closed' | 'merged';
      branch: undefined | string;
      checks: undefined | 'pending' | 'success' | 'failure';
      at: number;
    }>
  >;
  'github:changelog': Query<
    {
      projectId: Id<'projects'>;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        numItems: number;
        cursor: null | string;
      };
    },
    {
      page: Array<{
        _id: Id<'changelogEntries'>;
        repo: string;
        tag: string;
        name: string;
        notes: string;
        url: string;
        author: undefined | string;
        prerelease: boolean;
        publishedAt: number;
        issues: Array<{
          _id: Id<'issues'>;
          key: string;
          title: string;
          status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
        }>;
      }>;
      isDone: boolean;
      continueCursor: string;
    }
  >;
  'history:search': Query<
    { kind?: string; topic?: string; source?: string; project?: string; outcome?: string; q: string },
    { sessions: Array<SessionHit>; items: Array<ItemHit>; messages: Array<Hit> }
  >;
  'history:list': Query<
    {
      kind?: string;
      topic?: string;
      project?: string;
      automated?: boolean;
      outcome?: string;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        numItems: number;
        cursor: null | string;
      };
    },
    {
      page: Array<Doc<'historySessions'>>;
      isDone: boolean;
      continueCursor: string;
      splitCursor?: null | string;
      pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
    }
  >;
  'history:map': Query<
    Record<string, never>,
    Array<{
      id: Id<'historySessions'>;
      title: string;
      project: string;
      source: string;
      topic: undefined | string;
      kind: undefined | string;
      outcome: undefined | string;
      flagged: undefined | boolean;
      endedAt: number;
      messages: number;
    }>
  >;
  'history:mapItems': Query<
    { project: string },
    Array<{
      id: Id<'historyItems'>;
      session: Id<'historySessions'>;
      type: 'open' | 'decision';
      seq: number;
      text: string;
      state: undefined | 'resolved' | 'superseded';
      flagged: undefined | boolean;
    }>
  >;
  'history:watcher': Query<Record<string, never>, null | { at: number; claude: boolean; jev: boolean }>;
  'history:facets': Query<
    { project?: string },
    { kinds: Array<string>; outcomes: Array<string>; topics: Array<string> }
  >;
  'history:projects': Query<Record<string, never>, Array<{ name: string; sessions: number }>>;
  'history:messages': Query<
    { limit?: number; from: number; sessionId: Id<'historySessions'> },
    null | {
      session: Doc<'historySessions'>;
      parent: null | { id: Id<'historySessions'>; title: string };
      children: Array<{ id: Id<'historySessions'>; title: string; messages: number }>;
      from: number;
      next: number;
      prev: number;
      messages: Array<{ seq: number; role: 'user' | 'assistant'; at: number; text: string }>;
      items: Array<{
        type: 'open' | 'decision';
        seq: number;
        text: string;
        state: undefined | 'resolved' | 'superseded';
        flagged: undefined | boolean;
      }>;
    }
  >;
  'history:clear': Mutation<Record<string, never>, null>;
  'historyWeb:mapItemsAll': Query<
    Record<string, never>,
    Array<{
      id: Id<'historyItems'>;
      session: Id<'historySessions'>;
      type: 'open' | 'decision';
      seq: number;
      text: string;
      state: undefined | 'resolved' | 'superseded';
      flagged: undefined | boolean;
    }>
  >;
  'historyWeb:importedCounts': Query<{ source: string }, Array<{ id: string; count: number }>>;
  'historyWeb:ingestMine': Mutation<
    {
      sessions: Array<{
        title?: string;
        project?: string;
        messages: Array<{ at: number; text: string; role: 'user' | 'assistant' }>;
        id: string;
        startedAt: number;
        from: number;
        source: string;
      }>;
    },
    Array<{ id: string; count: number; changed?: boolean }>
  >;
  'inbox:handoffs': Query<{ workspaceId: Id<'workspaces'> }, Handoff[]>;
  'inbox:closeHandoff': Mutation<{ workspaceId: Id<'workspaces'>; id: string; outcome: string }, null>;
  'inbox:list': Query<
    { done?: boolean; workspaceId: Id<'workspaces'> },
    Array<{
      older: boolean;
      n: Doc<'notifications'>;
      actor: undefined | { name: string; kind: 'human' | 'agent' };
      projectId: undefined | Id<'projects'>;
      threadId: undefined | Id<'messages'>;
      source: {
        name: string;
        kind: 'board' | 'agent' | 'issue' | 'doc' | 'channel' | 'thread' | 'form' | 'item';
        key: string;
      };
    }>
  >;
  'inbox:snoozed': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      older: boolean;
      n: Doc<'notifications'>;
      actor: undefined | { name: string; kind: 'human' | 'agent' };
      projectId: undefined | Id<'projects'>;
      threadId: undefined | Id<'messages'>;
      source: {
        name: string;
        kind: 'board' | 'agent' | 'issue' | 'doc' | 'channel' | 'thread' | 'form' | 'item';
        key: string;
      };
    }>
  >;
  'inbox:unreadCount': Query<{ workspaceId: Id<'workspaces'> }, number>;
  'inbox:waitingCount': Query<{ workspaceId: Id<'workspaces'> }, number>;
  'inbox:markRead': Mutation<{ id: Id<'notifications'> }, null>;
  'inbox:setDone': Mutation<{ id: Id<'notifications'>; done: boolean }, null>;
  'inbox:markManyDone': Mutation<{ workspaceId: Id<'workspaces'>; ids: Array<Id<'notifications'>> }, number>;
  'inbox:reopenMany': Mutation<{ workspaceId: Id<'workspaces'>; ids: Array<Id<'notifications'>> }, number>;
  'inbox:markManyRead': Mutation<{ workspaceId: Id<'workspaces'>; ids: Array<Id<'notifications'>> }, null>;
  'inbox:restoreDone': Mutation<{ at: number; workspaceId: Id<'workspaces'> }, boolean>;
  'inbox:snooze': Mutation<{ workspaceId: Id<'workspaces'>; until: number; ids: Array<Id<'notifications'>> }, number>;
  'inbox:unsnooze': Mutation<{ workspaceId: Id<'workspaces'>; ids: Array<Id<'notifications'>> }, null>;
  'issueBulk:update': Mutation<
    {
      runs?: number;
      status?: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      priority?: number;
      assigneeId?: null | Id<'members'>;
      dueDate?: null | string;
      addLabels?: Array<string>;
      removeLabels?: Array<string>;
      workspaceId: Id<'workspaces'>;
      issueIds: Array<Id<'issues'>>;
    },
    {
      updated: number;
      skipped: Array<{ issueId: Id<'issues'>; reason: string }>;
      undo: Array<{
        before: {
          status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
          priority: number;
          assigneeId: null | Id<'members'>;
          dueDate: null | string;
          labels: Array<string>;
        };
        after: {
          status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
          priority: number;
          assigneeId: null | Id<'members'>;
          dueDate: null | string;
          labels: Array<string>;
        };
        seen: number;
        issueId: Id<'issues'>;
      }>;
    }
  >;
  'issueBulk:undo': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      items: Array<{
        before: {
          status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
          priority: number;
          assigneeId: null | Id<'members'>;
          dueDate: null | string;
          labels: Array<string>;
        };
        after: {
          status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
          priority: number;
          assigneeId: null | Id<'members'>;
          dueDate: null | string;
          labels: Array<string>;
        };
        seen: number;
        issueId: Id<'issues'>;
      }>;
    },
    { restored: number; kept: number; skipped: Array<{ issueId: Id<'issues'>; reason: string }> }
  >;
  'issueBulk:start': Mutation<
    {
      runs?: number;
      status?: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      priority?: number;
      assigneeId?: null | Id<'members'>;
      dueDate?: null | string;
      addLabels?: Array<string>;
      removeLabels?: Array<string>;
      workspaceId: Id<'workspaces'>;
      issueIds: Array<Id<'issues'>>;
    },
    Id<'issueBulkJobs'>
  >;
  'issueBulk:undoJob': Mutation<{ workspaceId: Id<'workspaces'>; jobId: Id<'issueBulkJobs'> }, Id<'issueBulkJobs'>>;
  'issueBulk:job': Query<
    { workspaceId: Id<'workspaces'>; jobId: Id<'issueBulkJobs'> },
    null | {
      kind: 'undo' | 'update';
      total: number;
      processed: number;
      updated: number;
      kept: number;
      skipped: number;
      updatedAt: number;
      finished: boolean;
    }
  >;
  'issueBulk:move': Mutation<
    { folderId?: Id<'folders'>; projectId: Id<'projects'>; issueIds: Array<Id<'issues'>> },
    { moved: Array<{ issueId: Id<'issues'>; key: string }>; skipped: Array<{ issueId: Id<'issues'>; reason: string }> }
  >;
  'issueViews:list': Query<
    { projectId: Id<'projects'> },
    Array<{
      _id: Id<'issueViews'>;
      name: string;
      view: {
        stale?: boolean;
        sort: null | { by: 'due' | 'title' | 'created' | 'priority' | 'updated'; dir: 'asc' | 'desc' };
        labels: Array<string>;
        q: string;
        who: 'agents' | 'none' | 'all' | 'me';
        folder: string;
        pins: boolean;
        priorities: Array<number>;
        statuses: Array<'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'>;
      };
    }>
  >;
  'issueViews:save': Mutation<
    {
      name: string;
      projectId: Id<'projects'>;
      view: {
        stale?: boolean;
        sort: null | { by: 'due' | 'title' | 'created' | 'priority' | 'updated'; dir: 'asc' | 'desc' };
        labels: Array<string>;
        q: string;
        who: 'agents' | 'none' | 'all' | 'me';
        folder: string;
        pins: boolean;
        priorities: Array<number>;
        statuses: Array<'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'>;
      };
    },
    { id: Id<'issueViews'>; replaced: boolean }
  >;
  'issueViews:rename': Mutation<{ name: string; viewId: Id<'issueViews'> }, null>;
  'issueViews:remove': Mutation<{ viewId: Id<'issueViews'> }, null>;
  'issues:list': Query<
    {
      filter?: {
        labels?: Array<string>;
        priorities?: Array<number>;
        statuses?: Array<'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled'>;
      };
      closedLimit?: number;
      projectId: Id<'projects'>;
    },
    null | {
      rows: Array<{
        issue: {
          parentId: undefined | Id<'issues'>;
          children: undefined | { done: number; total: number };
          _id: Id<'issues'>;
          _creationTime: number;
          workQueue?: {
            expiresAt?: number;
            runId?: Id<'runs'>;
            claimedBy?: Id<'members'>;
            summary?: string;
            pullRequest?: string;
            evidenceUrl?: string;
            reviewedAt?: number;
            reviewNote?: string;
            dependsOn: Array<Id<'issues'>>;
            reviewerId: Id<'members'>;
            budgetMinutes: number;
            maxAttempts: number;
            attempts: number;
            revision: number;
            state: 'in_review' | 'canceled' | 'queued' | 'working' | 'accepted';
          };
          folderId?: Id<'folders'>;
          /** How far its "Done when" list is. The description itself comes with `issues:get`. */
          checklist?: { done: number; total: number };
          assigneeId?: Id<'members'>;
          dueDate?: string;
          updatedAt?: number;
          createdAt?: number;
          descriptionRevision?: number;
          descriptionBy?: Id<'members'>;
          revision?: number;
          claim?: { runId?: Id<'runs'>; sessionId?: Id<'liveSessions'>; at: number; memberId: Id<'members'> };
          completedAt?: number;
          statusAt?: number;
          review?: { round: number; blocking: number; verdict: 'approve' | 'changes' };
          extraRounds?: number;
          duplicateOf?: Id<'issues'>;
          number: number;
          workspaceId: Id<'workspaces'>;
          projectId: Id<'projects'>;
          title: string;
          status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
          priority: number;
          creatorId: Id<'members'>;
          labels: Array<string>;
          rank: number;
        };
        assignee:
          undefined | { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
        key: string;
      }>;
      canEdit: boolean;
      canComment: boolean;
      truncated: boolean;
      columns: {
        done: { shown: number; total: number; capped?: boolean };
        canceled: { shown: number; total: number; capped?: boolean };
      };
      labels: Array<{ label: string; count: number }>;
      reviewRounds: number;
      triage: number;
    }
  >;
  /** The open issues of each project the caller can see, counted to 100. A project with none is left out. */
  'issues:openCounts': Query<{ workspaceId: Id<'workspaces'> }, Array<{ open: number; projectId: Id<'projects'> }>>;
  'issues:mine': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      issue: {
        parentId: undefined | Id<'issues'>;
        children: undefined | { done: number; total: number };
        _id: Id<'issues'>;
        _creationTime: number;
        workQueue?: {
          expiresAt?: number;
          runId?: Id<'runs'>;
          claimedBy?: Id<'members'>;
          summary?: string;
          pullRequest?: string;
          evidenceUrl?: string;
          reviewedAt?: number;
          reviewNote?: string;
          dependsOn: Array<Id<'issues'>>;
          reviewerId: Id<'members'>;
          budgetMinutes: number;
          maxAttempts: number;
          attempts: number;
          revision: number;
          state: 'in_review' | 'canceled' | 'queued' | 'working' | 'accepted';
        };
        folderId?: Id<'folders'>;
        /** How far its "Done when" list is. The description itself comes with `issues:get`. */
        checklist?: { done: number; total: number };
        assigneeId?: Id<'members'>;
        dueDate?: string;
        updatedAt?: number;
        createdAt?: number;
        descriptionRevision?: number;
        descriptionBy?: Id<'members'>;
        revision?: number;
        claim?: { runId?: Id<'runs'>; sessionId?: Id<'liveSessions'>; at: number; memberId: Id<'members'> };
        completedAt?: number;
        statusAt?: number;
        review?: { round: number; blocking: number; verdict: 'approve' | 'changes' };
        extraRounds?: number;
        duplicateOf?: Id<'issues'>;
        number: number;
        workspaceId: Id<'workspaces'>;
        projectId: Id<'projects'>;
        title: string;
        status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
        priority: number;
        creatorId: Id<'members'>;
        labels: Array<string>;
        rank: number;
      };
      key: string;
      project: { _id: Id<'projects'>; name: string; color: string };
    }>
  >;
  'issues:get': Query<
    { issueId: Id<'issues'> },
    null | {
      canEdit: boolean;
      canComment: boolean;
      claim?: { lapsesAt: number; by: string; session?: string };
      issue: {
        parentId: undefined | Id<'issues'>;
        children: undefined | { done: number; total: number };
        _id: Id<'issues'>;
        _creationTime: number;
        workQueue?: {
          expiresAt?: number;
          runId?: Id<'runs'>;
          claimedBy?: Id<'members'>;
          summary?: string;
          pullRequest?: string;
          evidenceUrl?: string;
          reviewedAt?: number;
          reviewNote?: string;
          dependsOn: Array<Id<'issues'>>;
          reviewerId: Id<'members'>;
          budgetMinutes: number;
          maxAttempts: number;
          attempts: number;
          revision: number;
          state: 'in_review' | 'canceled' | 'queued' | 'working' | 'accepted';
        };
        folderId?: Id<'folders'>;
        description?: string;
        assigneeId?: Id<'members'>;
        dueDate?: string;
        updatedAt?: number;
        createdAt?: number;
        descriptionRevision?: number;
        descriptionBy?: Id<'members'>;
        revision?: number;
        claim?: { runId?: Id<'runs'>; sessionId?: Id<'liveSessions'>; at: number; memberId: Id<'members'> };
        completedAt?: number;
        statusAt?: number;
        review?: { round: number; blocking: number; verdict: 'approve' | 'changes' };
        extraRounds?: number;
        ticks?: Array<{ ref?: string; at: number; by: Id<'members'>; text: string }>;
        duplicateOf?: Id<'issues'>;
        number: number;
        workspaceId: Id<'workspaces'>;
        projectId: Id<'projects'>;
        title: string;
        status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
        priority: number;
        creatorId: Id<'members'>;
        mcpClient?: string;
        mcpVia?: string;
        labels: Array<string>;
        rank: number;
      };
      key: string;
      assignee:
        undefined | { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
      creator: undefined | { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
      parent?: {
        _id: Id<'issues'>;
        key: string;
        title: string;
        status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      };
      tickers: { [key: string]: string };
    }
  >;
  'issues:children': Query<
    { issueId: Id<'issues'> },
    Array<{
      _id: Id<'issues'>;
      key: string;
      title: string;
      status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      assignee:
        undefined | { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
    }>
  >;
  'issues:parentChoices': Query<
    { issueId: Id<'issues'> },
    Array<{
      _id: Id<'issues'>;
      key: string;
      title: string;
      status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
    }>
  >;
  'issues:check': Mutation<{ ref?: string; text: string; done: boolean; index: number; issueId: Id<'issues'> }, null>;
  'issues:activity': Query<
    {
      issueId: Id<'issues'>;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        numItems: number;
        cursor: null | string;
      };
    },
    | { page: Array<never>; isDone: boolean; continueCursor: string; pageStatus?: undefined; splitCursor?: undefined }
    | {
        page: Array<{
          entry: Omit<Doc<'issueActivity'>, 'relatedIssueId'>;
          author:
            undefined | { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
          names: { [key: string]: string };
        }>;
        continueCursor: string;
        isDone: boolean;
        pageStatus: null;
        splitCursor: null;
      }
  >;
  'issues:assignable': Query<{ folderId?: Id<'folders'>; projectId: Id<'projects'> }, Array<Id<'members'>>>;
  'issues:create': Mutation<
    {
      folderId?: Id<'folders'>;
      description?: string;
      status?: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      parentId?: Id<'issues'>;
      priority?: number;
      assigneeId?: Id<'members'>;
      dueDate?: string;
      labels?: Array<string>;
      projectId: Id<'projects'>;
      title: string;
    },
    { id: Id<'issues'>; key: string }
  >;
  'issues:descriptionHistory': Query<
    { issueId: Id<'issues'> },
    Array<{
      revision: number;
      description: string;
      author: undefined | { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
      savedAt: number;
    }>
  >;
  'issues:update': Mutation<
    {
      description?: string;
      title?: string;
      status?: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      parentId?: null | Id<'issues'>;
      priority?: number;
      assigneeId?: null | Id<'members'>;
      dueDate?: null | string;
      descriptionRevision?: number;
      labels?: Array<string>;
      closeWithOpenChildren?: boolean;
      issueId: Id<'issues'>;
    },
    null
  >;
  'issues:duplicateChoices': Query<
    { issueId: Id<'issues'> },
    Array<{
      _id: Id<'issues'>;
      key: string;
      title: string;
      status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      likely: boolean;
    }>
  >;
  'issues:triage': Mutation<
    {
      status?: 'backlog' | 'todo';
      duplicateOf?: Id<'issues'>;
      reason?: string;
      issueId: Id<'issues'>;
      decision: 'duplicate' | 'accept' | 'decline';
    },
    null
  >;
  'issues:move': Mutation<
    {
      before?: Id<'issues'>;
      after?: Id<'issues'>;
      status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
      issueId: Id<'issues'>;
    },
    null
  >;
  'issues:comment': Mutation<{ files?: FileArg[]; body: string; issueId: Id<'issues'> }, null>;
  'keys:startPairing': Mutation<
    {
      perms?: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      invited?: boolean;
      workspaceId: Id<'workspaces'>;
      label: string;
    },
    { pairingId: Id<'pairings'>; code: string }
  >;
  'keys:pairing': Query<
    { pairingId: Id<'pairings'> },
    null | {
      state: 'waiting' | 'connected' | 'expired';
      device: undefined | string;
      found: Array<{ note?: string; name: string; ready: boolean }>;
    }
  >;
  'keys:create': Mutation<
    {
      perms?: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      workspaceId: Id<'workspaces'>;
      label: string;
    },
    { id: Id<'apiKeys'>; key: string }
  >;
  'keys:list': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      _id: Id<'apiKeys'>;
      label: string;
      hint: string;
      perms: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      runnerStopped?: boolean;
      lastUsedAt: undefined | number;
      revoked: boolean;
      createdAt: number;
      agents: Array<string>;
    }>
  >;
  'keys:revoke': Mutation<{ keyId: Id<'apiKeys'> }, null>;
  'keys:revokeMany': Mutation<
    { workspaceId: Id<'workspaces'>; keyIds: Array<Id<'apiKeys'>> },
    { done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'keys:createWorkspaceKey': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      name: string;
      level: 'read' | 'write';
      projectIds: Array<Id<'projects'>>;
      days: number;
    },
    { id: Id<'apiKeys'>; key: string; agentId: Id<'members'> }
  >;
  'keys:workspaceKeys': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      _id: Id<'apiKeys'>;
      name: string;
      hint: string;
      level: 'read' | 'write';
      projects: Array<{ _id: Id<'projects'>; name: string }>;
      expiresAt: number;
      lastUsedAt: undefined | number;
      revoked: boolean;
      createdAt: number;
    }>
  >;
  // The library: pages, tables, canvases, app pages and files, in one list and one order.
  'library:page': Query<
    {
      workspaceId: Id<'workspaces'>;
      projectId?: Id<'projects'>;
      paginationOpts: { id?: number; endCursor?: null | string; cursor: null | string; numItems: number };
      /** Left out: every kind, without the pictures that are part of a page. */
      kinds?: Array<LibraryKind>;
      sort?: 'edited' | 'made' | 'name';
      /** A page's type and status. Asking for either leaves the other kinds out. */
      docType?: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
      status?: 'in_review' | 'draft' | 'approved' | 'superseded';
      archived?: boolean;
      /** Null for what is in no folder. */
      folderId?: null | Id<'folders'>;
      folderIds?: Array<Id<'folders'>>;
      /** Whether each row says what a small picture of it shows. */
      pictures?: boolean;
    },
    { page: Array<LibraryItem>; isDone: boolean; continueCursor: string }
  >;
  'knowledge:page': Query<
    {
      projectId?: Id<'projects'>;
      folderId?: null | Id<'folders'>;
      status?: 'in_review' | 'draft' | 'approved' | 'superseded';
      archived?: boolean;
      tag?: string;
      docType?: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
      folderIds?: Array<Id<'folders'>>;
      workspaceId: Id<'workspaces'>;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        cursor: null | string;
        numItems: number;
      };
    },
    {
      page: Array<{
        docType: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
        status: 'in_review' | 'draft' | 'approved' | 'superseded';
        shownStatus: 'in_review' | 'draft' | 'approved' | 'superseded' | 'review_overdue';
        effectiveFolderId: undefined | Id<'folders'>;
        excerpt: string;
        updatedByLabel: string;
        _id: Id<'docs'>;
        _creationTime: number;
        sourceId?: string;
        projectId?: Id<'projects'>;
        folderId?: Id<'folders'>;
        icon?: string;
        parentId?: Id<'docs'>;
        revision?: number;
        reviewedAt?: number;
        databaseRowId?: Id<'databaseRows'>;
        databaseTemplateId?: Id<'databaseTemplates'>;
        searchTail?: string;
        archivedWith?: Id<'docs'>;
        tags?: Array<string>;
        sourceUrl?: string;
        sourceHash?: string;
        sourceRevision?: number;
        sourceBaseVersion?: number;
        restoreProvenance?: {
          sourceId?: string;
          workspaceId?: string;
          sourceHash?: string;
          documentId: string;
          restoredAt: number;
        };
        reviewedBy?: Id<'members'>;
        reviewDueAt?: number;
        supersededBy?: Id<'docs'>;
        metadataVersion?: number;
        revisionMaintenanceAt?: number;
        font?: 'sans' | 'serif';
        workspaceId: Id<'workspaces'>;
        title: string;
        createdBy: Id<'members'>;
        archived: boolean;
        updatedAt: number;
        updatedBy: Id<'members'>;
      }>;
      isDone: boolean;
      continueCursor: string;
    }
  >;
  'knowledge:search': Query<
    {
      type?: 'board' | 'row' | 'message' | 'issue' | 'doc';
      projectId?: Id<'projects'>;
      workspace?: boolean;
      workspaceId: Id<'workspaces'>;
      q: string;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        cursor: null | string;
        numItems: number;
      };
    },
    | { page: Array<SearchHit>; isDone: boolean; continueCursor: string; truncated?: undefined }
    | { page: Array<SearchHit>; isDone: boolean; truncated: boolean; continueCursor: string }
  >;
  'knowledge:details': Query<
    { docId: Id<'docs'> },
    null | {
      doc: Doc<'docs'>;
      canEdit: boolean;
      parent: null | DocReference;
      successor: null | DocReference;
      children: Array<DocReference>;
      links: Array<DocReference>;
      backlinks: Array<DocReference>;
      attachments: Array<Doc<'docMedia'>>;
      childrenComplete: boolean;
      outgoingComplete: boolean;
      backlinksComplete: boolean;
      linksComplete: boolean;
      attachmentsComplete: boolean;
    }
  >;
  'knowledge:updateMetadata': Mutation<
    {
      status?: 'in_review' | 'draft' | 'approved' | 'superseded';
      docType?: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
      tags?: Array<string>;
      sourceUrl?: null | string;
      reviewDueAt?: null | number;
      supersededBy?: null | Id<'docs'>;
      expectedRevision?: number;
      expectedMetadataVersion?: number;
      docId: Id<'docs'>;
    },
    { metadataVersion: number }
  >;
  'knowledge:move': Mutation<{ folderId?: null | Id<'folders'>; parentId: null | Id<'docs'>; docId: Id<'docs'> }, null>;
  'knowledge:revisions': Query<
    {
      revision?: number;
      docId: Id<'docs'>;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        cursor: null | string;
        numItems: number;
      };
    },
    RevisionPage
  >;
  'knowledge:exportPage': Action<{ docId: Id<'docs'> }, ExportResult>;
  'knowledge:importDocument': Action<
    {
      projectId?: Id<'projects'>;
      folderId?: Id<'folders'>;
      parentId?: Id<'docs'>;
      markdown?: string;
      docType?: 'note' | 'brief' | 'decision' | 'procedure' | 'reference';
      tags?: Array<string>;
      sourceUrl?: string;
      reviewDueAt?: null | number;
      blocks?: Array<any>;
      expectedRevision?: number;
      baseVersion?: number;
      sourceId: string;
      workspaceId: Id<'workspaces'>;
      title: string;
      sourceHash: string;
    },
    ImportResult
  >;
  'linkPreview:fetchPreview': Action<
    { url: string; boardId: Id<'boards'> },
    { title: string; description: string; host: string; url: string; image: string }
  >;
  'liveSessions:mine': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      _id: Id<'liveSessions'>;
      agentId: Id<'members'>;
      cli: 'claude' | 'codex';
      handle: string;
      cwd: undefined | string;
      startedAt: number;
      lastSeenAt: number;
      issue: undefined | { _id: Id<'issues'>; projectId: Id<'projects'>; key: string; title: string };
    }>
  >;
  'mcpOAuth:inspect': Query<
    {
      requestedScope?: string;
      clientId: string;
      resource: string;
      redirectUri: string;
      challenge: string;
      responseType: string;
      challengeMethod: string;
    },
    null | {
      name: string;
      redirectUri: string;
      host: string;
      verifiedAs: null | string;
      resource: string;
      canWrite: boolean;
      /** A yes here can be for all of the person's spaces. */
      everywhere: boolean;
    }
  >;
  'mcpOAuth:existingAgent': Query<
    { workspaceId: Id<'workspaces'>; name: string },
    null | {
      perms: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
    }
  >;
  'mcpOAuth:consent': Mutation<
    {
      agentName?: string;
      requestedScope?: string;
      as?: 'agent' | 'me';
      agentPerms?: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      workspaceId: Id<'workspaces'>;
      clientId: string;
      scope: 'read' | 'write';
      resource: string;
      redirectUri: string;
      challenge: string;
      responseType: string;
      challengeMethod: string;
      /** All of the person's spaces, not only this workspace. Never for an agent. */
      everywhere?: boolean;
    },
    { code: string; redirectUri: string }
  >;
  'mcpOAuth:list': Query<
    { paginationOpts: { endCursor?: string; cursor: null | string; numItems: number } },
    {
      isDone: boolean;
      continueCursor: string;
      page: Array<{
        /** The AI has signed in with it. Until then it was only agreed to. */
        connected: boolean;
        revoked: boolean;
        createdAt: number;
        agent?: string;
        id: Id<'mcpGrants'>;
        name: string;
        /** It works in all of the person's spaces, so it names no workspace. */
        everywhere?: true;
        /** The spaces that the person keeps it out of, for one that works in all of them. */
        off?: Array<Id<'workspaces'>>;
        workspaceId: null | Id<'workspaces'>;
        workspaceName: null | string;
        scope: 'read' | 'write';
      }>;
    }
  >;
  'mcpOAuth:revokeMany': Mutation<
    { grantIds: Array<Id<'mcpGrants'>> },
    { done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'mcpOAuth:revoke': Mutation<{ grantId: Id<'mcpGrants'> }, null>;
  'members:list': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      workspaceKey?: { projects: Array<Id<'projects'>>; expiresAt: number; level: 'read' | 'write' };
      member: Doc<'members'>;
      avatarUrl: undefined | string;
      email: undefined | string;
      status: undefined | Doc<'agentStatus'>;
      grants: Array<{
        _id: Id<'grants'>;
        projectId: undefined | Id<'projects'>;
        perms: {
          agents: 'none' | 'view' | 'comment' | 'edit';
          boards: 'none' | 'view' | 'comment' | 'edit';
          docs: 'none' | 'view' | 'comment' | 'edit';
          issues: 'none' | 'view' | 'comment' | 'edit';
          chat: 'none' | 'view' | 'comment' | 'edit';
        };
      }>;
    }>
  >;
  'members:mentionable': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{ id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string }>
  >;
  'members:ofProject': Query<
    { projectId: Id<'projects'> },
    Array<{
      id: Id<'members'>;
      name: string;
      kind: 'human' | 'agent';
      role: 'owner' | 'admin' | 'member' | 'guest';
      avatarUrl: undefined | string;
      via: 'admin' | 'workspace' | 'project';
      perms:
        | undefined
        | {
            agents: 'none' | 'view' | 'comment' | 'edit';
            boards: 'none' | 'view' | 'comment' | 'edit';
            docs: 'none' | 'view' | 'comment' | 'edit';
            issues: 'none' | 'view' | 'comment' | 'edit';
            chat: 'none' | 'view' | 'comment' | 'edit';
          };
      doing: undefined | string;
      lastSeen: undefined | number;
    }>
  >;
  // Someone made a guest loses their access to the whole workspace, and this says what went.
  'members:setRole': Mutation<
    { role: 'owner' | 'admin' | 'member' | 'guest'; memberId: Id<'members'> },
    null | { lost: LostAccess }
  >;
  'members:setAccess': Mutation<
    {
      projectId?: Id<'projects'>;
      perms: null | {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      memberId: Id<'members'>;
    },
    null
  >;
  'members:remove': Mutation<{ memberId: Id<'members'> }, null>;
  'members:setRoleMany': Mutation<
    { workspaceId: Id<'workspaces'>; role: 'owner' | 'admin' | 'member' | 'guest'; memberIds: Array<Id<'members'>> },
    {
      done: number;
      skipped: Array<{ id: string; reason: string }>;
      lost?: Array<LostAccess & { id: Id<'members'> }>;
    }
  >;
  'members:removeMany': Mutation<
    { workspaceId: Id<'workspaces'>; memberIds: Array<Id<'members'>> },
    { done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'members:leave': Mutation<{ workspaceId: Id<'workspaces'> }, null>;
  'messages:list': Query<
    {
      channelId: Id<'channels'>;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        numItems: number;
        cursor: null | string;
      };
    },
    {
      page: Array<{
        message: Doc<'messages'>;
        author: { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
        names: { [key: string]: string };
      }>;
      isDone: boolean;
      continueCursor: string;
      splitCursor?: null | string;
      pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
    }
  >;
  'messages:thread': Query<
    { limit?: number; rootId: Id<'messages'> },
    null | {
      root: {
        message: Doc<'messages'>;
        author: { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
        names: { [key: string]: string };
      };
      replies: Array<{
        message: Doc<'messages'>;
        author: { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
        names: { [key: string]: string };
      }>;
      hasEarlier: boolean;
    }
  >;
  /** The first message of each thread in the channel, the last answered first. */
  'messages:threads': Query<
    {
      channelId: Id<'channels'>;
      paginationOpts: {
        id?: number;
        endCursor?: null | string;
        maximumRowsRead?: number;
        maximumBytesRead?: number;
        numItems: number;
        cursor: null | string;
      };
    },
    {
      page: Array<{
        message: Doc<'messages'>;
        author: { _id: Id<'members'>; name: string; kind: 'human' | 'agent'; avatarUrl: undefined | string };
        names: { [key: string]: string };
      }>;
      isDone: boolean;
      continueCursor: string;
      splitCursor?: null | string;
      pageStatus?: null | 'SplitRecommended' | 'SplitRequired';
    }
  >;
  /** Who a plain reply in the thread goes to, and what it does. Null when no AI has spoken there. */
  'messages:answers': Query<
    { rootId: Id<'messages'> },
    null | {
      agentId: Id<'members'>;
      name: string;
      /** `ready`: a run has it. `open`: its open session hears it. `inbox`: nothing here can start it, so it reads it at its
       *  next check-in. The rest start nothing: a tag would ask its owner, a limit is used up, it is archived, it cannot
       *  see the channel, or this person may not use AIs here. */
      state: 'ready' | 'open' | 'inbox' | 'owner' | 'limit' | 'archived' | 'unseen' | 'denied';
      reason?: string;
      owner?: string;
      device?: string;
      lastSeen?: number;
      level?: 'chat' | 'edit';
    }
  >;
  'messages:channel': Query<{ channelId: Id<'channels'> }, null | { channel: Doc<'channels'>; canPost: boolean }>;
  'messages:send': Mutation<MessageArgs, Id<'messages'>>;
  'messages:deliver': Mutation<
    MessageArgs,
    {
      notTold: Array<{ id: Id<'members'>; name: string; canShare: boolean }>;
      nobodyTold: boolean;
      id: Id<'messages'>;
      /** The AIs a run has it for. An older core does not say. */
      started?: Array<Id<'members'>>;
    }
  >;
  'messages:edit': Mutation<
    { id: Id<'messages'>; body: string },
    { notTold: Array<{ id: Id<'members'>; name: string; canShare: boolean }>; nobodyTold: boolean }
  >;
  'messages:remove': Mutation<{ id: Id<'messages'> }, null>;
  'messages:removeMany': Mutation<
    { workspaceId: Id<'workspaces'>; ids: Array<Id<'messages'>> },
    { deleted: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'messages:shareMention': Mutation<{ memberId: Id<'members'>; messageId: Id<'messages'> }, null>;
  'messages:resolve': Mutation<{ id: Id<'messages'>; resolved: boolean }, null>;
  'moveKnowledge:start': Mutation<{ projectId: Id<'projects'>; to: Id<'projects'> }, { done: boolean }>;
  /** What one of the caller's own AI connections may do. An `mcpGrants` id is an app, an `apiKeys` id a device. */
  // An AI in all of the person's spaces has its own settings in each, so the workspace has to be named.
  'permissions:get': Query<
    { connectionId: Id<'mcpGrants'> | Id<'apiKeys'>; workspaceId?: Id<'workspaces'> },
    {
      connectionId: Id<'mcpGrants'> | Id<'apiKeys'>;
      /** It can change nothing, whatever the settings say. */
      readOnly: boolean;
      groups: Array<{ group: PermissionGroup; name: string; setting: PermissionSetting; default: PermissionSetting }>;
    }
  >;
  'permissions:set': Mutation<
    {
      connectionId: Id<'mcpGrants'> | Id<'apiKeys'>;
      workspaceId?: Id<'workspaces'>;
      group: PermissionGroup;
      setting: PermissionSetting;
    },
    null
  >;
  'presence:room': Query<
    { roomId: string },
    null | { topic: string; memberId: Id<'members'>; pass: string; key: PresenceKey }
  >;
  'presence:boardRoom': Query<
    { boardId: Id<'boards'> },
    null | { topic: string; memberId: Id<'members'>; name: string; pass: string; key: PresenceKey }
  >;
  'projects:create': Mutation<{ color?: string; workspaceId: Id<'workspaces'>; name: string }, Id<'projects'>>;
  'projects:update': Mutation<
    {
      name?: string;
      description?: string;
      status?: 'archived' | 'done' | 'active' | 'paused';
      color?: string;
      key?: string;
      projectId: Id<'projects'>;
    },
    null
  >;
  'prosemirror:getSnapshot': Query<
    { version?: number; id: string },
    { content: null } | { content: string; version: number }
  >;
  'prosemirror:latestVersion': Query<{ id: string }, null | number>;
  'prosemirror:getSteps': Query<
    { id: string; version: number },
    { clientIds: Array<string | number>; steps: Array<string>; version: number }
  >;
  'prosemirror:submitSnapshot': Mutation<{ id: string; version: number; content: string }, null>;
  'prosemirror:submitSteps': Mutation<
    { id: string; version: number; steps: Array<string>; clientId: string | number },
    | { status: 'needs-rebase'; steps: Array<string>; clientIds: Array<string | number> }
    | { status: 'synced'; steps?: undefined; clientIds?: undefined }
  >;
  'releaseFeeds:list': Query<
    { projectId: Id<'projects'>; productId: string },
    null | {
      canManage: boolean;
      authorityDevice?: string;
      canRetryHere?: boolean;
      repos: Array<{
        waiting: number;
        stopped: number;
        last?: { at: number; message: string; ok: boolean };
        githubRepoId: Id<'githubRepos'>;
        fullName: string;
        defaultBranch: string;
        mode: 'pulls' | 'pushes' | 'off';
      }>;
    }
  >;
  'releaseFeeds:set': Mutation<
    { projectId: Id<'projects'>; productId: string; githubRepoId: Id<'githubRepos'>; mode: 'pulls' | 'pushes' | 'off' },
    null
  >;
  'releaseFeeds:retry': Mutation<
    { projectId: Id<'projects'>; productId: string; githubRepoId: Id<'githubRepos'> },
    number
  >;
  'reviews:list': Query<
    { issueId: Id<'issues'> },
    null | {
      rounds: Array<{
        _id: Id<'reviews'>;
        round: number;
        reviewer: string;
        model: undefined | string;
        verdict: 'approve' | 'changes';
        pr: undefined | string;
        commit: undefined | string;
        findings: Array<{ issueKey?: string; issueId?: Id<'issues'>; text: string; blocking: boolean }>;
        at: number;
      }>;
      maxRounds: number;
      extraRounds: number;
      blocking: Array<string>;
      canRecord: boolean;
      canDecide: boolean;
    }
  >;
  'reviews:add': Mutation<
    {
      commit?: string;
      reviewer?: string;
      model?: string;
      pr?: string;
      issueId: Id<'issues'>;
      verdict: 'approve' | 'changes';
      findings: Array<{ text: string; blocking: boolean }>;
    },
    { round: number; of: number; blocking: number }
  >;
  'reviews:allowRound': Mutation<{ issueId: Id<'issues'> }, number>;
  'reviews:promote': Mutation<{ index: number; reviewId: Id<'reviews'> }, { id: Id<'issues'>; key: string }>;
  'rooms:createCode': Mutation<
    {
      projectId?: Id<'projects'>;
      role?: 'owner' | 'admin' | 'member' | 'guest';
      perms?: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      maxUses?: number;
      expiresInDays?: number;
      workspaceId: Id<'workspaces'>;
    },
    { id: Id<'roomCodes'>; display: string }
  >;
  'rooms:listCodes': Query<
    { workspaceId: Id<'workspaces'> },
    Array<{
      _id: Id<'roomCodes'>;
      display: string;
      projectId: undefined | Id<'projects'>;
      projectName: undefined | string;
      role: 'owner' | 'admin' | 'member' | 'guest';
      perms: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      uses: number;
      maxUses: undefined | number;
      expiresAt: undefined | number;
      revoked: boolean;
      email: undefined | string;
      createdAt: number;
    }>
  >;
  'rooms:revokeCode': Mutation<{ codeId: Id<'roomCodes'> }, null>;
  'rooms:enter': Mutation<
    { code: string },
    | { ok: false; error: string; workspaceId?: undefined; projectId?: undefined; name?: undefined }
    | {
        ok: true;
        workspaceId: Id<'workspaces'>;
        projectId: undefined | Id<'projects'>;
        name: string;
        error?: undefined;
      }
  >;
  'runLimits:availability': Query<
    { refreshAt?: number; workspaceId: Id<'workspaces'> },
    Array<{
      agentId: Id<'members'>;
      /** How far a run this person starts reaches there. An older core does not say. */
      level?: 'chat' | 'edit';
      access:
        | {
            allowed: boolean;
            canRequest?: boolean;
            reason: undefined | string;
            used: number;
            usageCapped: boolean;
            limit: null | number;
            remaining: null | number;
            resetsAt: undefined | number;
          }
        | { allowed: boolean; canRequest?: boolean; reason: string; used: number; usageCapped: boolean; limit: null; remaining: null };
      runner: boolean;
      device: undefined | string;
    }>
  >;
  'runLimits:releaseHolds': Query<
    { cursor?: string; workspaceId: Id<'workspaces'> },
    {
      runs: Array<{
        keyId: Id<'apiKeys'>;
        device: string;
        disconnected: boolean;
        runId: Id<'runs'>;
        agent: string;
        startedBy: string;
        status: 'done' | 'failed' | 'queued' | 'running' | 'cancelled';
        startedAt: undefined | number;
        heardAt: number;
        foreign: boolean;
        quiet: boolean;
      }>;
      cursor: null | string;
    }
  >;
  'runLimits:devices': Query<
    { refreshAt?: number; workspaceId: Id<'workspaces'> },
    Array<{
      keyId: Id<'apiKeys'>;
      label: string;
      ownerId: Id<'members'>;
      ownerName: string;
      settings:
        | undefined
        | {
            agentDailyLimit: number;
            levels: Array<{
              agents?: Array<{ level: 'edit' | 'chat'; agentId: Id<'members'> }>;
              memberId: Id<'members'>;
              level: 'edit' | 'chat';
            }>;
            push?: Array<Id<'members'>>;
            dailyLimit: number;
            allowed: Array<Id<'members'>>;
            overrides: Array<{ memberId: Id<'members'>; limit: null | number }>;
          };
      access: {
        allowed: boolean;
        reason: undefined | string;
        used: number;
        usageCapped: boolean;
        canRequest?: boolean;
        limit: null | number;
        remaining: null | number;
        resetsAt: undefined | number;
      };
      usage: Array<{
        memberId: Id<'members'>;
        access: {
          allowed: boolean;
          reason: undefined | string;
          used: number;
          usageCapped: boolean;
          limit: null | number;
          remaining: null | number;
          resetsAt: undefined | number;
        };
      }>;
      held:
        | undefined
        | {
            unreadable: boolean;
            runs: Array<{
              runId: Id<'runs'>;
              agent: string;
              startedBy: string;
              status: 'done' | 'failed' | 'queued' | 'running' | 'cancelled';
              startedAt: undefined | number;
              heardAt: number;
              foreign: boolean;
              quiet: boolean;
            }>;
          };
      agentRuns: undefined | { used: number; limit: number };
      agents: undefined | Array<{ agentId: Id<'members'>; name: string }>;
    }>
  >;
  'runLimits:update': Mutation<
    {
      settings: {
        push?: Array<Id<'members'>>;
        levels?: Array<{
          agents?: Array<{ level: 'edit' | 'chat'; agentId: Id<'members'> }>;
          memberId: Id<'members'>;
          level: 'edit' | 'chat';
        }>;
        agentDailyLimit?: number;
        dailyLimit: number;
        allowed: Array<Id<'members'>>;
        overrides: Array<{ memberId: Id<'members'>; limit: null | number }>;
      };
      keyId: Id<'apiKeys'>;
    },
    null
  >;
  'runRequests:list': Query<
    { workspaceId: Id<'workspaces'> },
    Array<Omit<Doc<'runRequests'>, 'askerId' | 'ownerId' | 'deviceKeyId' | 'activityId'> & { mine: boolean }>
  >;
  'runRequests:decide': Mutation<
    { requestId: Id<'runRequests'>; decision: 'send' | 'dismiss' | 'withdraw'; level?: 'chat' | 'edit'; reason?: string },
    Id<'runs'> | null
  >;
  'runs:start': Action<
    {
      projectId?: Id<'projects'>;
      channelId?: Id<'channels'>;
      issueId?: Id<'issues'>;
      agentId: Id<'members'>;
      prompt: string;
    },
    Id<'runs'> | { requestId: Id<'runRequests'> }
  >;
  'runs:cancel': Mutation<{ runId: Id<'runs'> }, null>;
  'runs:cancelMany': Mutation<
    { workspaceId: Id<'workspaces'>; runIds: Array<Id<'runs'>> },
    { done: number; skipped: Array<{ id: string; reason: string }> }
  >;
  'runs:release': Mutation<{ runId: Id<'runs'> }, null>;
  'runs:releaseDevice': Mutation<{ runIds?: Array<Id<'runs'>>; keyId: Id<'apiKeys'> }, number>;
  'runs:list': Query<
    { issueId?: Id<'issues'>; workspaceId: Id<'workspaces'> },
    Array<{
      run: {
        _id: Id<'runs'>;
        _creationTime: number;
        order?: number;
        projectId?: Id<'projects'>;
        startedAt?: number;
        instructions?: string;
        instructionsBy?: Id<'members'>;
        channelId?: Id<'channels'>;
        issueId?: Id<'issues'>;
        claimedBy?: string;
        level?: 'edit' | 'chat';
        waiting?: string;
        threadId?: Id<'messages'>;
        device?: string;
        afterRunId?: Id<'runs'>;
        starterId?: Id<'members'>;
        requesterOwnerId?: Id<'members'>;
        accountableStarterIds?: Array<Id<'members'>>;
        sentBy?: Id<'members'>;
        approvedLevel?: 'chat' | 'edit';
        attribution?: string;
        deviceKeyId?: Id<'apiKeys'>;
        requeuedAt?: number;
        preamble?: string;
        cwd?: string;
        parentRunId?: Id<'runs'>;
        depth?: number;
        chainRootId?: Id<'runs'>;
        requesterKeyId?: Id<'apiKeys'>;
        conversation?: string;
        actedAt?: number;
        /** When its answer was in the thread it was asked in. What is left of the run is its closing. */
        answeredAt?: number;
        heartbeatAt?: number;
        claimNonceHash?: string;
        unstarted?: boolean;
        launchState?: 'pending' | 'authorized';
        outstandingHold?: boolean;
        retained?: boolean;
        releasedAt?: number;
        foreignHold?: boolean;
        endedAt?: number;
        exit?: number;
        tail?: string;
        workspaceId: Id<'workspaces'>;
        expiresAt: number;
        status: 'done' | 'failed' | 'queued' | 'running' | 'cancelled';
        agentId: Id<'members'>;
        requestedBy: Id<'members'>;
        prompt: string;
        task?: string;
      };
      agent: { _id: Id<'members'>; name: string };
      requestedBy: string;
      resumed: boolean;
    }>
  >;
  'today:month': Query<
    { workspaceId: Id<'workspaces'>; month: string; timeZone: string },
    { month: string; timeZone: string; days: Array<{ date: string; startsAt: number; counts: number[] }> }
  >;
  'today:day': Query<{ workspaceId: Id<'workspaces'>; date: string; timeZone: string }, TodayDay>;
  'search:all': Query<
    { workspaceId: Id<'workspaces'>; q: string },
    Array<{
      projectId?: Id<'projects'>;
      url?: string;
      channelId?: Id<'channels'>;
      threadId?: Id<'messages'>;
      sub: string;
      id: string;
      title: string;
      kind: 'board' | 'row' | 'message' | 'folder' | 'issue' | 'doc';
    }>
  >;
  // Everything the Share window draws, or null when the project is not theirs to see.
  'sharing:project': Query<
    { projectId: Id<'projects'> },
    null | {
      projectId: Id<'projects'>;
      name: string;
      canShare: boolean;
      /** Why not, in words for a person. Missing when they can. */
      reason?: string;
      people: Array<{
        memberId: Id<'members'>;
        name: string;
        role: 'owner' | 'admin' | 'member' | 'guest';
        /** What lets them in: their role, access to the whole workspace, or this project. */
        via: 'admin' | 'workspace' | 'project';
        you: boolean;
        canChange: boolean;
        /** Missing for someone who may not share, except on their own row. */
        level?: ShareWord;
        agents?: AgentsWord;
        avatarUrl?: string;
        /** For owners and admins. */
        email?: string;
      }>;
      /** The levels this server takes. Empty when they cannot share. */
      levels: ShareLevel[];
      canStartAgents: boolean;
      canLink: boolean;
      /** How someone new is let in: KRNL Cloud's own route, or a one-use link to send them. */
      invite: 'cloud' | 'link';
      invitations: ShareCode[];
      link: null | ShareCode;
      /** Null where only KRNL Cloud can count. A null limit is no limit. */
      guests: null | { limit: null; used: number; left: null };
    }
  >;
  // View unless told otherwise. The status cloud means they are new, so ask POST /api/cloud/people instead.
  'sharing:share': Mutation<
    { projectId: Id<'projects'>; email: string; level?: ShareLevel; startAgents?: boolean },
    | { status: 'already' | 'shared'; memberId: Id<'members'>; level: ShareWord; agents: AgentsWord }
    | { status: 'cloud'; email: string }
    | ({ status: 'invited'; email: string; expiresAt: number } & Omit<ShareCode, 'email' | 'expiresAt'>)
  >;
  'sharing:setLevel': Mutation<
    { projectId: Id<'projects'>; memberId: Id<'members'>; level: ShareLevel; startAgents?: boolean },
    { memberId: Id<'members'>; level: ShareWord; agents: AgentsWord }
  >;
  // All of a guest's projects at once. A missing level keeps theirs, or is View for a new one.
  'sharing:setProjects': Mutation<
    { memberId: Id<'members'>; projects: Array<{ projectId: Id<'projects'>; level?: ShareLevel }> },
    null
  >;
  // A guest left with no project leaves the workspace.
  'sharing:stop': Mutation<
    { projectId: Id<'projects'>; memberId: Id<'members'> },
    { memberId: Id<'members'>; leftWorkspace: boolean }
  >;
  // Null turns the link off. Refused on KRNL Cloud, which invites by address.
  'sharing:setLink': Mutation<
    { projectId: Id<'projects'>; level: null | ShareLevel },
    null | { codeId: Id<'roomCodes'>; code: string; path: string; level: ShareWord }
  >;
  'sharing:cancelInvitation': Mutation<{ codeId: Id<'roomCodes'> }, null>;
  'sharing:setMembersCanShare': Mutation<{ workspaceId: Id<'workspaces'>; on: boolean }, null>;
  // The caller's own spaces on this server (docs/spaces.md). On KRNL Cloud each is on its own server, and
  // /api/spaces joins them.
  'spaces:list': Query<
    Record<string, never>,
    Array<{
      id: Id<'workspaces'>;
      name: string;
      kind: SpaceKind;
      role: 'owner' | 'admin' | 'member' | 'guest';
      color?: string;
      /** Whether members and guests may bring their own AIs in. */
      ownAis: boolean;
      state: 'ready';
    }>
  >;
  'spaces:connection': Query<
    { connectionId: Id<'mcpGrants'> },
    {
      id: Id<'mcpGrants'>;
      name: string;
      scope: 'read' | 'write';
      createdAt: number;
      everywhere: boolean;
      /** It is in one workspace, and "Use it in all my spaces" would do something. */
      canWiden: boolean;
      spaces: Array<{
        id: Id<'workspaces'>;
        name: string;
        kind: SpaceKind;
        color?: string;
        on: boolean;
        /** The team keeps members' own AIs out. */
        stopped: boolean;
      }>;
    }
  >;
  'spaces:everywhere': Mutation<{ connectionId: Id<'mcpGrants'> }, { connectionId: Id<'mcpGrants'> }>;
  'spaces:switch': Mutation<{ connectionId: Id<'mcpGrants'>; workspaceId: Id<'workspaces'>; on: boolean }, null>;
  'spaces:setOwnAis': Mutation<{ workspaceId: Id<'workspaces'>; allow: boolean }, null>;
  'users:me': Query<Record<string, never>, null | Doc<'users'>>;
  'users:ensure': Mutation<{ name?: string; email?: string; avatarUrl?: string }, Id<'users'>>;
  'users:acceptTerms': Mutation<{ version: number }, null>;
  'users:rename': Mutation<{ name: string }, null>;
  'whatChanged:status': Query<
    { projectId: Id<'projects'> },
    {
      linked: boolean;
      products: Array<{ productId: string; origin: string; name: null | string; slug: null | string }>;
      canManage: boolean;
      role: 'editor' | 'publisher' | 'viewer';
      provisioning: null | string;
    }
  >;
  'whatChanged:link': Action<{ token: string; projectId: Id<'projects'>; origin: string; productId: string }, null>;
  'whatChanged:products': Action<{ projectId: Id<'projects'> }, Array<WorkspaceChoice>>;
  'whatChanged:enable': Action<
    {
      name?: string;
      productId?: string;
      slug?: string;
      timezone?: string;
      workspaceId: string;
      projectId: Id<'projects'>;
    },
    Enabled
  >;
  'whatChanged:unlink': Action<
    { productId?: string; projectId: Id<'projects'> },
    { revoked: boolean; notice: null | string }
  >;
  'whatChanged:command': Action<
    { productId?: string; projectId: Id<'projects'>; args: any; command: string },
    {
      ok: boolean;
      data?: { [key: string]: unknown } & { products?: Array<{ id: string }> };
      error?: { code: string; message: string };
    }
  >;
  'whatChanged:captureIssue': Action<
    { productId?: string; projectId: Id<'projects'>; issueId: Id<'issues'> },
    {
      ok: boolean;
      data?: { [key: string]: unknown } & { products?: Array<{ id: string }> };
      error?: { code: string; message: string };
    }
  >;
  'whatsTrue:status': Query<
    { projectId: Id<'projects'> },
    {
      product: null | { name: string; slug: string; appUrl: string; provisioned: boolean };
      canManage: boolean;
      available: boolean;
      provisioning: null | string;
    }
  >;
  'whatsTrue:products': Action<
    { projectId: Id<'projects'> },
    { workspaces: Array<WorkspaceChoice>; signUp: null | string }
  >;
  'whatsTrue:enable': Action<
    { name?: string; productId?: string; slug?: string; workspaceId: string; projectId: Id<'projects'> },
    { name: string; appUrl: string }
  >;
  'whatsTrue:link': Action<
    { token: string; projectId: Id<'projects'>; origin: string },
    { name: string; appUrl: string }
  >;
  'whatsTrue:unlink': Action<{ projectId: Id<'projects'> }, { revoked: boolean; notice: null | string }>;
  'whatsTrue:overview': Action<
    { projectId: Id<'projects'> },
    {
      due: Array<{ due: string; title: string; url: string; docId: string; tier: string }>;
      stale: Array<{
        id: string;
        status: string;
        url: string;
        issue: null | { url: string; key: string };
        tier: string;
        docTitle: string;
        reasons: Array<string>;
        openedAt: number;
      }>;
      product: {
        name: string;
        repo: string;
        appUrl: string;
        enforced: null | boolean;
        indexedAt: null | number;
        indexError: null | string;
      };
      tiers: Array<{ stale: number; tier: string; published: number; overdue: number }>;
    }
  >;
  'workQueue:list': Query<
    { projectId: Id<'projects'> },
    | {
        rows: Array<{
          issue: {
            parentId: undefined | Id<'issues'>;
            children: undefined | { done: number; total: number };
            _id: Id<'issues'>;
            _creationTime: number;
            workQueue?: {
              expiresAt?: number;
              runId?: Id<'runs'>;
              claimedBy?: Id<'members'>;
              summary?: string;
              pullRequest?: string;
              evidenceUrl?: string;
              reviewedAt?: number;
              reviewNote?: string;
              dependsOn: Array<Id<'issues'>>;
              reviewerId: Id<'members'>;
              budgetMinutes: number;
              maxAttempts: number;
              attempts: number;
              revision: number;
              state: 'in_review' | 'canceled' | 'queued' | 'working' | 'accepted';
            };
            folderId?: Id<'folders'>;
            description?: string;
            assigneeId?: Id<'members'>;
            dueDate?: string;
            updatedAt?: number;
            createdAt?: number;
            descriptionRevision?: number;
            descriptionBy?: Id<'members'>;
            revision?: number;
            claim?: { runId?: Id<'runs'>; sessionId?: Id<'liveSessions'>; at: number; memberId: Id<'members'> };
            completedAt?: number;
            statusAt?: number;
            review?: { round: number; blocking: number; verdict: 'approve' | 'changes' };
            extraRounds?: number;
            ticks?: Array<{ ref?: string; at: number; by: Id<'members'>; text: string }>;
            duplicateOf?: Id<'issues'>;
            number: number;
            workspaceId: Id<'workspaces'>;
            projectId: Id<'projects'>;
            title: string;
            status: 'triage' | 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
            priority: number;
            creatorId: Id<'members'>;
            labels: Array<string>;
            rank: number;
          };
          key: string;
          owner: string;
          reviewer: string;
          blocked: boolean;
        }>;
        truncated: boolean;
      }
    | { rows: Array<never>; truncated: boolean }
  >;
  'workQueue:configure': Mutation<
    {
      workerId?: Id<'members'>;
      issueId: Id<'issues'>;
      dependsOn: Array<Id<'issues'>>;
      reviewerId: Id<'members'>;
      budgetMinutes: number;
      maxAttempts: number;
    },
    null
  >;
  'workQueue:claim': Mutation<
    { issueId: Id<'issues'>; revision: number; startAgent?: boolean },
    { revision: number; expiresAt: number; runId?: Id<'runs'> }
  >;
  'workQueue:submit': Mutation<
    {
      runId?: Id<'runs'>;
      issueId: Id<'issues'>;
      revision: number;
      summary: string;
      pullRequest: string;
      evidenceUrl: string;
    },
    null
  >;
  'workQueue:review': Mutation<{ note: string; issueId: Id<'issues'>; revision: number; accept: boolean }, null>;
  'workQueue:recover': Mutation<{ cancel: boolean; note: string; issueId: Id<'issues'>; revision: number }, null>;
  'workingRules:get': Query<
    { projectId?: Id<'projects'>; workspaceId: Id<'workspaces'> },
    null | {
      review?: { custom: boolean; blocking: Array<string>; maxRounds: number };
      text: string;
      revision: number;
      updatedAt: undefined | number;
      updatedBy: undefined | string;
      canEdit: boolean;
    }
  >;
  'workingRules:save': Mutation<
    { projectId?: Id<'projects'>; workspaceId: Id<'workspaces'>; text: string; expectedRevision: number },
    number
  >;
  'workingRules:saveReview': Mutation<
    {
      workspaceId: Id<'workspaces'>;
      projectId: Id<'projects'>;
      blocking: Array<string>;
      maxRounds: number;
      expectedRevision: number;
    },
    number
  >;
  'workspaceDeletion:schedule': Mutation<{ workspaceId: Id<'workspaces'>; confirm: string }, { at: number }>;
  'workspaceDeletion:cancel': Mutation<{ workspaceId: Id<'workspaces'> }, null>;
  'support:status': Query<
    { workspaceId: Id<'workspaces'> },
    {
      now: number;
      permission: null | { until: number; edit: boolean; all: boolean; projects: Array<Id<'projects'>> };
      visits: Array<{
        id: string;
        when: number;
        until: number | null;
        machine: boolean;
        reason: string;
        changes: Array<{
          when: number;
          kind: 'issue' | 'doc' | 'board' | 'database';
          renamed: boolean;
          description: boolean;
          id?: string;
          title?: string;
          projectId?: Id<'projects'> | null;
        }>;
      }>;
    }
  >;
  'support:allow': Mutation<
    { workspaceId: Id<'workspaces'>; days: 1 | 3 | 7; edit: boolean; all: boolean; projects: Array<Id<'projects'>> },
    null
  >;
  'support:stop': Mutation<{ workspaceId: Id<'workspaces'> }, null>;
  'workspaces:create': Mutation<{ name: string }, Id<'workspaces'>>;
  'workspaces:mine': Query<
    Record<string, never>,
    Array<{ _id: Id<'workspaces'>; name: string; color: string; role: 'owner' | 'admin' | 'member' | 'guest' }>
  >;
  'workspaces:get': Query<
    { workspaceId: Id<'workspaces'> },
    null | {
      cloudPlan?: 'solo' | 'team';
      workspace: Doc<'workspaces'>;
      me: Doc<'members'>;
      perms: {
        agents: 'none' | 'view' | 'comment' | 'edit';
        boards: 'none' | 'view' | 'comment' | 'edit';
        docs: 'none' | 'view' | 'comment' | 'edit';
        issues: 'none' | 'view' | 'comment' | 'edit';
        chat: 'none' | 'view' | 'comment' | 'edit';
      };
      projects: Array<{
        project: {
          _id: Id<'projects'>;
          _creationTime: number;
          description?: string;
          deletingAt?: number;
          deletionId?: Id<'deletions'>;
          moving?: {
            next?: Id<'_scheduled_functions'>;
            folders: Array<{ to: Id<'folders'>; from: Id<'folders'> }>;
            to: Id<'projects'>;
            top: Id<'folders'>;
          };
          movingIn?: Id<'projects'>;
          noRepository?: boolean;
          workspaceId: Id<'workspaces'>;
          name: string;
          order: number;
          status: 'archived' | 'done' | 'active' | 'paused';
          color: string;
          key: string;
          nextIssueNumber: number;
        };
        perms: {
          agents: 'none' | 'view' | 'comment' | 'edit';
          boards: 'none' | 'view' | 'comment' | 'edit';
          docs: 'none' | 'view' | 'comment' | 'edit';
          issues: 'none' | 'view' | 'comment' | 'edit';
          chat: 'none' | 'view' | 'comment' | 'edit';
        };
      }>;
      channels: Array<Doc<'channels'>>;
      folders: Array<Doc<'folders'>>;
    }
  >;
  'workspaces:update': Mutation<{ name?: string; color?: string; workspaceId: Id<'workspaces'> }, null>;
  'workspaces:setAgentTriage': Mutation<{ workspaceId: Id<'workspaces'>; on: boolean }, null>;
  'workspaces:visit': Mutation<{ workspaceId: Id<'workspaces'> }, null>;
};

type Modules<K> = K extends `${infer M}:${string}` ? M : never;
type Api = {
  [M in Modules<keyof Rpc>]: {
    [K in keyof Rpc as K extends `${M}:${infer N}` ? N : never]: Rpc[K];
  };
};
export const api = anyApi as unknown as Api;
