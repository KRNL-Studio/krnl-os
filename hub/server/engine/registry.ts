// Every table the engine stores: the app's schema, the components it uses, and
// the system tables Convex provides. Each gets a stable number (it is part of
// every ID made for it), its indexes, its search indexes and its validator.
//
// Numbers for the app's tables are the ones the Convex deployment used, so the
// IDs exported from it decode to the same tables here. Never renumber a table.
import appSchema from '../../convex/schema';
import rateLimiterSchema from '../../node_modules/@convex-dev/rate-limiter/dist/component/schema.js';
import prosemirrorSchema from '../../node_modules/@convex-dev/prosemirror-sync/dist/component/schema.js';

export type Index = { name: string; fields: string[] };
export type SearchIndex = { name: string; searchField: string; filterFields: string[] };
export type TableInfo = {
  /** The name stored in `documents.tbl`: the table name, prefixed with its component path. */
  key: string;
  component: string;
  name: string;
  number: number;
  indexes: Index[];
  searchIndexes: SearchIndex[];
  documentType: any;
};

export const APP_NUMBERS: Record<string, number> = {
  agentStatus: 10001,
  agentTokens: 10002,
  boards: 10003,
  channels: 10004,
  docs: 10005,
  grants: 10006,
  issueActivity: 10007,
  issues: 10008,
  members: 10009,
  messages: 10010,
  notifications: 10011,
  projects: 10012,
  roomCodes: 10013,
  runs: 10014,
  secrets: 10015,
  users: 10016,
  workspaces: 10017,
  apiKeys: 10018,
  boardMedia: 10019,
  boardOps: 10020,
  pairings: 10021,
  authAccounts: 10022,
  authRateLimits: 10023,
  authRefreshTokens: 10024,
  authSessions: 10025,
  authVerificationCodes: 10026,
  authVerifiers: 10027,
  historyMessages: 10028,
  historySessions: 10029,
  historyItems: 10030,
  historyNodes: 10031,
  // Pinned at the numbers they were given from NEXT_APP_NUMBER while unpinned (by sorted name), so
  // their existing ids keep decoding to them. Pin every new table here: an unpinned one shifts the
  // numbers of any other unpinned table that sorts after it (registry.test.ts checks this).
  folders: 10100,
  runRefusals: 10101,
  agentSessions: 10102,
  docRevisions: 10103,
  docLinks: 10104,
  mcpClients: 10105,
  mcpGrants: 10106,
  mcpCodes: 10107,
  mcpTokens: 10108,
  docMedia: 10109,
  databaseRelationEdges: 10120,
  databaseTemplates: 10130,
  databaseForms: 10131,
  databases: 10110,
  databaseRows: 10111,
  databaseViews: 10112,
  databaseChanges: 10113,
  databaseComments: 10114,
  databaseConfirmations: 10115,
  docEdits: 10160,
  issueDescriptions: 10171,
  githubInstallations: 10180,
  githubRepos: 10181,
  githubLinks: 10182,
  githubDeliveries: 10183,
  changelogEntries: 10184,
  sites: 10190,
  siteConnections: 10191,
  pins: 10192,
  issueMedia: 10193,
  issueViews: 10194,
  clientErrors: 10200,
  errorDigests: 10201,
  deletions: 10210,
  ssoCodes: 10220,
  databaseImports: 10250,
  databaseImportChunks: 10251,
  releaseFeeds: 10260,
  releaseFeedQueue: 10261,
  releaseSends: 10262,
  githubReleaseReceipts: 10264,
  releaseCommandAttempts: 10263,
  issueMoves: 10270,
  runIssues: 10271,
  liveSessions: 10280,
  retiredKeys: 10290,
  signIns: 10300,
  githubStrays: 10310,
  githubProposals: 10320,
  workingRules: 10330,
  staleDigests: 10340,
  reviews: 10350,
  whatsTrueLinks: 10360,
  whatsTrueEvents: 10370,
  ssoSessions: 10380,
  boardComments: 10390,
  issueBulkJobs: 10400,
  issueBulkPieces: 10401,
  githubConnectionAttempts: 10402,
};
// Tables added to the app's schema after the move get numbers from here up.
const NEXT_APP_NUMBER = 10100;

const COMPONENT_NUMBERS: Record<string, number> = {
  'rateLimiter/rateLimits': 30001,
  'rateLimiter/pendingUpdates': 30002,
  'prosemirrorSync/snapshots': 30011,
  'prosemirrorSync/deltas': 30012,
};

// _storage keeps Convex's own number (540), so the storage IDs boards hold still resolve.
const SYSTEM_NUMBERS: Record<string, number> = { _storage: 540, _scheduled_functions: 20002 };

type AnySchema = { tables: Record<string, { export(): any }>; schemaValidation?: boolean };

const tables = new Map<string, TableInfo>();
const byNumber = new Map<number, TableInfo>();

function add(info: TableInfo) {
  if (byNumber.has(info.number)) throw new Error(`Table number ${info.number} used twice (${info.key})`);
  tables.set(info.key, info);
  byNumber.set(info.number, info);
}

function addSchema(component: string, schema: AnySchema, numberFor: (name: string) => number) {
  for (const [name, def] of Object.entries(schema.tables)) {
    const e = def.export();
    add({
      key: component ? `${component}/${name}` : name,
      component,
      name,
      number: numberFor(name),
      indexes: e.indexes.map((i: any) => ({ name: i.indexDescriptor, fields: i.fields })),
      searchIndexes: e.searchIndexes.map((i: any) => ({
        name: i.indexDescriptor,
        searchField: i.searchField,
        filterFields: i.filterFields,
      })),
      documentType: schema.schemaValidation === false ? null : e.documentType,
    });
  }
}

let nextApp = NEXT_APP_NUMBER;
const sortedAppNames = Object.keys((appSchema as unknown as AnySchema).tables).sort();
const appNumber = new Map(sortedAppNames.map((n) => [n, APP_NUMBERS[n] ?? nextApp++]));
addSchema('', appSchema as unknown as AnySchema, (n) => appNumber.get(n)!);
addSchema('rateLimiter', rateLimiterSchema as unknown as AnySchema, (n) => COMPONENT_NUMBERS[`rateLimiter/${n}`]);
addSchema(
  'prosemirrorSync',
  prosemirrorSchema as unknown as AnySchema,
  (n) => COMPONENT_NUMBERS[`prosemirrorSync/${n}`],
);
for (const [name, number] of Object.entries(SYSTEM_NUMBERS)) {
  add({
    key: name,
    component: '',
    name,
    number,
    indexes: name === '_scheduled_functions' ? [{ name: 'by_scheduledTime', fields: ['scheduledTime'] }] : [],
    searchIndexes: [],
    documentType: null,
  });
}

/** The table a name refers to from inside `component` ('' for the app). */
export function tableFor(component: string, name: string): TableInfo {
  // System tables are shared: a component's `_storage` is the app's.
  const info = tables.get(name.startsWith('_') ? name : component ? `${component}/${name}` : name);
  if (!info) throw new Error(`Table "${name}" is not in the schema${component ? ` of component ${component}` : ''}`);
  return info;
}

export function tableByNumber(n: number | null): TableInfo | null {
  return n === null ? null : (byNumber.get(n) ?? null);
}

export function allTables(): TableInfo[] {
  return [...tables.values()];
}

/** The fields an index sorts by, ending in _creationTime and _id as in Convex. */
export function indexFields(info: TableInfo, indexName: string): string[] {
  if (indexName === 'by_creation_time') return ['_creationTime', '_id'];
  if (indexName === 'by_id') return ['_id'];
  const index = info.indexes.find((i) => i.name === indexName);
  if (!index) throw new Error(`Index "${indexName}" is not declared on table "${info.key}"`);
  return [...index.fields, '_creationTime', '_id'];
}
