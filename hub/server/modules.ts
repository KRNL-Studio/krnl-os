// Every module of Convex functions the engine can run, by the path Convex names it with.
// Generated from convex/*.ts by `npm run codegen`; server/engine.test.ts fails if it drifts.
type Loader = () => Promise<Record<string, unknown>>;

export const appModules: Record<string, Loader> = {
  accountDeletion: () => import('../convex/accountDeletion'),
  agentApi: () => import('../convex/agentApi'),
  agentDispatch: () => import('../convex/agentDispatch'),
  agentLimits: () => import('../convex/agentLimits'),
  agentLive: () => import('../convex/agentLive'),
  agents: () => import('../convex/agents'),
  archive: () => import('../convex/archive'),
  boardComments: () => import('../convex/boardComments'),
  boards: () => import('../convex/boards'),
  channels: () => import('../convex/channels'),
  clientErrors: () => import('../convex/clientErrors'),
  databaseAgent: () => import('../convex/databaseAgent'),
  databaseExport: () => import('../convex/databaseExport'),
  databaseFormHttp: () => import('../convex/databaseFormHttp'),
  databaseFormLimits: () => import('../convex/databaseFormLimits'),
  databaseForms: () => import('../convex/databaseForms'),
  databaseFormulas: () => import('../convex/databaseFormulas'),
  databaseImports: () => import('../convex/databaseImports'),
  databaseLinked: () => import('../convex/databaseLinked'),
  databasePages: () => import('../convex/databasePages'),
  databaseRelations: () => import('../convex/databaseRelations'),
  databaseRowCopies: () => import('../convex/databaseRowCopies'),
  databaseSheets: () => import('../convex/databaseSheets'),
  databaseSubitems: () => import('../convex/databaseSubitems'),
  databaseTemplates: () => import('../convex/databaseTemplates'),
  databases: () => import('../convex/databases'),
  deleteForever: () => import('../convex/deleteForever'),
  deletions: () => import('../convex/deletions'),
  devmode: () => import('../convex/devmode'),
  docs: () => import('../convex/docs'),
  docsNode: () => import('../convex/docsNode'),
  exports: () => import('../convex/exports'),
  filesAccess: () => import('../convex/filesAccess'),
  folders: () => import('../convex/folders'),
  github: () => import('../convex/github'),
  history: () => import('../convex/history'),
  historyWeb: () => import('../convex/historyWeb'),
  http: () => import('../convex/http'),
  importer: () => import('../convex/importer'),
  inbox: () => import('../convex/inbox'),
  issueAging: () => import('../convex/issueAging'),
  issueBulk: () => import('../convex/issueBulk'),
  issueViews: () => import('../convex/issueViews'),
  issues: () => import('../convex/issues'),
  keys: () => import('../convex/keys'),
  knowledge: () => import('../convex/knowledge'),
  knowledgeRestore: () => import('../convex/knowledgeRestore'),
  knowledgeTransport: () => import('../convex/knowledgeTransport'),
  linkPreview: () => import('../convex/linkPreview'),
  liveSessions: () => import('../convex/liveSessions'),
  mcpOAuth: () => import('../convex/mcpOAuth'),
  members: () => import('../convex/members'),
  messages: () => import('../convex/messages'),
  moveKnowledge: () => import('../convex/moveKnowledge'),
  presence: () => import('../convex/presence'),
  projects: () => import('../convex/projects'),
  prosemirror: () => import('../convex/prosemirror'),
  publicLimits: () => import('../convex/publicLimits'),
  releaseFeeds: () => import('../convex/releaseFeeds'),
  reviews: () => import('../convex/reviews'),
  revisionMaintenance: () => import('../convex/revisionMaintenance'),
  rooms: () => import('../convex/rooms'),
  runLimits: () => import('../convex/runLimits'),
  runs: () => import('../convex/runs'),
  search: () => import('../convex/search'),
  signInLimits: () => import('../convex/signInLimits'),
  signIns: () => import('../convex/signIns'),
  sso: () => import('../convex/sso'),
  users: () => import('../convex/users'),
  whatChanged: () => import('../convex/whatChanged'),
  whatsTrue: () => import('../convex/whatsTrue'),
  workQueue: () => import('../convex/workQueue'),
  workingRules: () => import('../convex/workingRules'),
  workspaceDeletion: () => import('../convex/workspaceDeletion'),
  workspaces: () => import('../convex/workspaces'),
};

export const componentModules: Record<string, Record<string, Loader>> = {
  rateLimiter: { lib: () => import('../node_modules/@convex-dev/rate-limiter/dist/component/lib.js') },
  prosemirrorSync: { lib: () => import('../node_modules/@convex-dev/prosemirror-sync/dist/component/lib.js') },
};

/** The loader map the engine takes: one function per component path. */
export function moduleLoaders() {
  const out: Record<string, (path: string) => Promise<Record<string, unknown>>> = {};
  for (const [component, mods] of Object.entries({ '': appModules, ...componentModules })) {
    out[component] = async (path) => {
      const load = mods[path];
      if (!load) throw new Error(`No module "${path}"${component ? ` in component ${component}` : ''}`);
      return await load();
    };
  }
  return out;
}
