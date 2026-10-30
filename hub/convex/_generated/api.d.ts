/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npm run codegen`.
 * @module
 */

import type * as accountDeletion from "../accountDeletion.js";
import type * as agentApi from "../agentApi.js";
import type * as agentDispatch from "../agentDispatch.js";
import type * as agentLimits from "../agentLimits.js";
import type * as agentLive from "../agentLive.js";
import type * as agents from "../agents.js";
import type * as archive from "../archive.js";
import type * as boardComments from "../boardComments.js";
import type * as boards from "../boards.js";
import type * as channels from "../channels.js";
import type * as clientErrors from "../clientErrors.js";
import type * as databaseAgent from "../databaseAgent.js";
import type * as databaseExport from "../databaseExport.js";
import type * as databaseFormHttp from "../databaseFormHttp.js";
import type * as databaseFormLimits from "../databaseFormLimits.js";
import type * as databaseForms from "../databaseForms.js";
import type * as databaseFormulas from "../databaseFormulas.js";
import type * as databaseImports from "../databaseImports.js";
import type * as databaseLinked from "../databaseLinked.js";
import type * as databasePages from "../databasePages.js";
import type * as databaseRelations from "../databaseRelations.js";
import type * as databaseRowCopies from "../databaseRowCopies.js";
import type * as databaseSheets from "../databaseSheets.js";
import type * as databaseSubitems from "../databaseSubitems.js";
import type * as databaseTemplates from "../databaseTemplates.js";
import type * as databases from "../databases.js";
import type * as deleteForever from "../deleteForever.js";
import type * as deletions from "../deletions.js";
import type * as devmode from "../devmode.js";
import type * as docs from "../docs.js";
import type * as docsNode from "../docsNode.js";
import type * as exports from "../exports.js";
import type * as filesAccess from "../filesAccess.js";
import type * as folders from "../folders.js";
import type * as github from "../github.js";
import type * as history from "../history.js";
import type * as historyWeb from "../historyWeb.js";
import type * as http from "../http.js";
import type * as importer from "../importer.js";
import type * as inbox from "../inbox.js";
import type * as issueAging from "../issueAging.js";
import type * as issueBulk from "../issueBulk.js";
import type * as issueViews from "../issueViews.js";
import type * as issues from "../issues.js";
import type * as keys from "../keys.js";
import type * as knowledge from "../knowledge.js";
import type * as knowledgeRestore from "../knowledgeRestore.js";
import type * as knowledgeTransport from "../knowledgeTransport.js";
import type * as lib_access from "../lib/access.js";
import type * as lib_agentBoards from "../lib/agentBoards.js";
import type * as lib_agentCaller from "../lib/agentCaller.js";
import type * as lib_agentHooks from "../lib/agentHooks.js";
import type * as lib_blocknote from "../lib/blocknote.js";
import type * as lib_boardOps from "../lib/boardOps.js";
import type * as lib_claims from "../lib/claims.js";
import type * as lib_clientErrors from "../lib/clientErrors.js";
import type * as lib_colors from "../lib/colors.js";
import type * as lib_databaseComputed from "../lib/databaseComputed.js";
import type * as lib_databaseRelations from "../lib/databaseRelations.js";
import type * as lib_databaseValues from "../lib/databaseValues.js";
import type * as lib_devmode from "../lib/devmode.js";
import type * as lib_devmodePass from "../lib/devmodePass.js";
import type * as lib_directory from "../lib/directory.js";
import type * as lib_docMentions from "../lib/docMentions.js";
import type * as lib_document from "../lib/document.js";
import type * as lib_duplicates from "../lib/duplicates.js";
import type * as lib_exportRows from "../lib/exportRows.js";
import type * as lib_exportWalk from "../lib/exportWalk.js";
import type * as lib_github from "../lib/github.js";
import type * as lib_issueActivity from "../lib/issueActivity.js";
import type * as lib_issueKeys from "../lib/issueKeys.js";
import type * as lib_knowledge from "../lib/knowledge.js";
import type * as lib_many from "../lib/many.js";
import type * as lib_media from "../lib/media.js";
import type * as lib_mentions from "../lib/mentions.js";
import type * as lib_mergeMoves from "../lib/mergeMoves.js";
import type * as lib_moves from "../lib/moves.js";
import type * as lib_notify from "../lib/notify.js";
import type * as lib_projectKeys from "../lib/projectKeys.js";
import type * as lib_provision from "../lib/provision.js";
import type * as lib_purge from "../lib/purge.js";
import type * as lib_releaseFeeds from "../lib/releaseFeeds.js";
import type * as lib_revisions from "../lib/revisions.js";
import type * as lib_runPolicy from "../lib/runPolicy.js";
import type * as lib_scan from "../lib/scan.js";
import type * as lib_sessionRoute from "../lib/sessionRoute.js";
import type * as lib_sessions from "../lib/sessions.js";
import type * as lib_signIns from "../lib/signIns.js";
import type * as lib_subIssues from "../lib/subIssues.js";
import type * as lib_textMerge from "../lib/textMerge.js";
import type * as lib_threads from "../lib/threads.js";
import type * as lib_turnstile from "../lib/turnstile.js";
import type * as lib_whatChanged from "../lib/whatChanged.js";
import type * as lib_whatsTrue from "../lib/whatsTrue.js";
import type * as lib_workQueueState from "../lib/workQueueState.js";
import type * as linkPreview from "../linkPreview.js";
import type * as liveSessions from "../liveSessions.js";
import type * as mcpOAuth from "../mcpOAuth.js";
import type * as members from "../members.js";
import type * as messages from "../messages.js";
import type * as moveKnowledge from "../moveKnowledge.js";
import type * as presence from "../presence.js";
import type * as projects from "../projects.js";
import type * as prosemirror from "../prosemirror.js";
import type * as publicLimits from "../publicLimits.js";
import type * as releaseFeeds from "../releaseFeeds.js";
import type * as reviews from "../reviews.js";
import type * as revisionMaintenance from "../revisionMaintenance.js";
import type * as rooms from "../rooms.js";
import type * as runLimits from "../runLimits.js";
import type * as runs from "../runs.js";
import type * as search from "../search.js";
import type * as signInLimits from "../signInLimits.js";
import type * as signIns from "../signIns.js";
import type * as sso from "../sso.js";
import type * as users from "../users.js";
import type * as whatChanged from "../whatChanged.js";
import type * as whatsTrue from "../whatsTrue.js";
import type * as workQueue from "../workQueue.js";
import type * as workingRules from "../workingRules.js";
import type * as workspaceDeletion from "../workspaceDeletion.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  accountDeletion: typeof accountDeletion;
  agentApi: typeof agentApi;
  agentDispatch: typeof agentDispatch;
  agentLimits: typeof agentLimits;
  agentLive: typeof agentLive;
  agents: typeof agents;
  archive: typeof archive;
  boardComments: typeof boardComments;
  boards: typeof boards;
  channels: typeof channels;
  clientErrors: typeof clientErrors;
  databaseAgent: typeof databaseAgent;
  databaseExport: typeof databaseExport;
  databaseFormHttp: typeof databaseFormHttp;
  databaseFormLimits: typeof databaseFormLimits;
  databaseForms: typeof databaseForms;
  databaseFormulas: typeof databaseFormulas;
  databaseImports: typeof databaseImports;
  databaseLinked: typeof databaseLinked;
  databasePages: typeof databasePages;
  databaseRelations: typeof databaseRelations;
  databaseRowCopies: typeof databaseRowCopies;
  databaseSheets: typeof databaseSheets;
  databaseSubitems: typeof databaseSubitems;
  databaseTemplates: typeof databaseTemplates;
  databases: typeof databases;
  deleteForever: typeof deleteForever;
  deletions: typeof deletions;
  devmode: typeof devmode;
  docs: typeof docs;
  docsNode: typeof docsNode;
  exports: typeof exports;
  filesAccess: typeof filesAccess;
  folders: typeof folders;
  github: typeof github;
  history: typeof history;
  historyWeb: typeof historyWeb;
  http: typeof http;
  importer: typeof importer;
  inbox: typeof inbox;
  issueAging: typeof issueAging;
  issueBulk: typeof issueBulk;
  issueViews: typeof issueViews;
  issues: typeof issues;
  keys: typeof keys;
  knowledge: typeof knowledge;
  knowledgeRestore: typeof knowledgeRestore;
  knowledgeTransport: typeof knowledgeTransport;
  "lib/access": typeof lib_access;
  "lib/agentBoards": typeof lib_agentBoards;
  "lib/agentCaller": typeof lib_agentCaller;
  "lib/agentHooks": typeof lib_agentHooks;
  "lib/blocknote": typeof lib_blocknote;
  "lib/boardOps": typeof lib_boardOps;
  "lib/claims": typeof lib_claims;
  "lib/clientErrors": typeof lib_clientErrors;
  "lib/colors": typeof lib_colors;
  "lib/databaseComputed": typeof lib_databaseComputed;
  "lib/databaseRelations": typeof lib_databaseRelations;
  "lib/databaseValues": typeof lib_databaseValues;
  "lib/devmode": typeof lib_devmode;
  "lib/devmodePass": typeof lib_devmodePass;
  "lib/directory": typeof lib_directory;
  "lib/docMentions": typeof lib_docMentions;
  "lib/document": typeof lib_document;
  "lib/duplicates": typeof lib_duplicates;
  "lib/exportRows": typeof lib_exportRows;
  "lib/exportWalk": typeof lib_exportWalk;
  "lib/github": typeof lib_github;
  "lib/issueActivity": typeof lib_issueActivity;
  "lib/issueKeys": typeof lib_issueKeys;
  "lib/knowledge": typeof lib_knowledge;
  "lib/many": typeof lib_many;
  "lib/media": typeof lib_media;
  "lib/mentions": typeof lib_mentions;
  "lib/mergeMoves": typeof lib_mergeMoves;
  "lib/moves": typeof lib_moves;
  "lib/notify": typeof lib_notify;
  "lib/projectKeys": typeof lib_projectKeys;
  "lib/provision": typeof lib_provision;
  "lib/purge": typeof lib_purge;
  "lib/releaseFeeds": typeof lib_releaseFeeds;
  "lib/revisions": typeof lib_revisions;
  "lib/runPolicy": typeof lib_runPolicy;
  "lib/scan": typeof lib_scan;
  "lib/sessionRoute": typeof lib_sessionRoute;
  "lib/sessions": typeof lib_sessions;
  "lib/signIns": typeof lib_signIns;
  "lib/subIssues": typeof lib_subIssues;
  "lib/textMerge": typeof lib_textMerge;
  "lib/threads": typeof lib_threads;
  "lib/turnstile": typeof lib_turnstile;
  "lib/whatChanged": typeof lib_whatChanged;
  "lib/whatsTrue": typeof lib_whatsTrue;
  "lib/workQueueState": typeof lib_workQueueState;
  linkPreview: typeof linkPreview;
  liveSessions: typeof liveSessions;
  mcpOAuth: typeof mcpOAuth;
  members: typeof members;
  messages: typeof messages;
  moveKnowledge: typeof moveKnowledge;
  presence: typeof presence;
  projects: typeof projects;
  prosemirror: typeof prosemirror;
  publicLimits: typeof publicLimits;
  releaseFeeds: typeof releaseFeeds;
  reviews: typeof reviews;
  revisionMaintenance: typeof revisionMaintenance;
  rooms: typeof rooms;
  runLimits: typeof runLimits;
  runs: typeof runs;
  search: typeof search;
  signInLimits: typeof signInLimits;
  signIns: typeof signIns;
  sso: typeof sso;
  users: typeof users;
  whatChanged: typeof whatChanged;
  whatsTrue: typeof whatsTrue;
  workQueue: typeof workQueue;
  workingRules: typeof workingRules;
  workspaceDeletion: typeof workspaceDeletion;
  workspaces: typeof workspaces;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
  presence: import("@convex-dev/presence/_generated/component.js").ComponentApi<"presence">;
  prosemirrorSync: import("@convex-dev/prosemirror-sync/_generated/component.js").ComponentApi<"prosemirrorSync">;
};
