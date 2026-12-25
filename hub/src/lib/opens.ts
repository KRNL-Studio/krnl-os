import { getFunctionName, makeFunctionReference, type FunctionArgs, type FunctionReference, type FunctionReturnType } from 'convex/server';
import { api, type Id } from '../../shared/api';
import { getAppPage } from '@/appPages/core';
import { dateBack } from './dates';
import { isIdOf, looksLikeId } from './ids';

type Ask = <Q extends FunctionReference<'query'>>(ref: Q, args: FunctionArgs<Q>) => void;
export type Client = { prefetch?: (ref: unknown, args: unknown) => void; current?: (name: string, args: unknown) => { value?: unknown } };
const first = (numItems: number) => ({ paginationOpts: { numItems, cursor: null } });

/** What a list opens with, and what the page shows of it until someone asks for more. */
export const FIRST_MESSAGES = 40;
export const FIRST_ACTIVITY = 50;
export const FIRST_ITEMS = 40;
export const FIRST_AIS = 50;
/** Pages that wait to be approved. Past 20 it says there are more. */
export const toReview = { status: 'in_review' as const, ...first(21) };
/** Closed issues fetched per column at first, and added each time the reader asks for more. */
export const CLOSED_PAGE = 200;
export const firstMessages = (channelId: Id<'channels'>) => ({ channelId, ...first(FIRST_MESSAGES) });

/** What the sheet beside the Inbox tells of a notice. */
export const threadOf = (rootId: Id<'messages'>) => ({ rootId, limit: 50 });
export const around = (channelId: Id<'channels'>) => ({ channelId, ...first(30) });
export const logOf = (issueId: Id<'issues'>) => ({ issueId, ...first(40) });

/** What a notice in the Inbox opens with. */
export function story({ n, threadId }: FunctionReturnType<typeof api.inbox.list>[number], ask: Ask) {
  if (n.messageId && threadId) {
    ask(api.messages.thread, threadOf(threadId));
    if (!n.channelId) return;
    ask(api.messages.channel, { channelId: n.channelId });
    if (threadId === n.messageId) ask(api.messages.list, around(n.channelId));
  } else if (n.issueId) {
    ask(api.issues.get, { issueId: n.issueId });
    ask(api.issues.activity, logOf(n.issueId));
    ask(api.attachments.issueFiles, { issueId: n.issueId });
  }
}

export const badgeCounts = makeFunctionReference<'query', { workspaceId: Id<'workspaces'> }, { unreadOther: number; waiting: number }>('inbox:badgeCounts');

/**
 * What the page at a path asks for as it opens, in the words its parts use. On a slow route each request is a third of a second, and
 * without this a page's parts ask one after another, each once the one above it has drawn. A question missing here costs a wait; one
 * nobody shows costs a query. tests/screens/round-trips.spec.ts counts the waits.
 */
export function questions(client: Client, path: string, ask: Ask) {
  const [, ws = '', rest = ''] = /^\/w\/([^/?#]+)\/?([^?#]*)/.exec(path) ?? [];
  // Only a workspace's id: the core refuses any other with an error, and the Shell shows Not found without asking.
  if (!isIdOf(ws, 'workspaces')) return;
  const workspaceId = ws as Id<'workspaces'>;
  const here = { workspaceId };
  /** What this browser has already. */
  const had = <Q extends FunctionReference<'query'>>(ref: Q, args: FunctionArgs<Q>) => client.current?.(getFunctionName(ref), args).value as FunctionReturnType<Q> | undefined;
  const [, project, page = '', id] = /^(?:p\/([^/]+)\/?)?([^/]*)(?:\/([^/]+))?/.exec(rest)!;
  const projectId = looksLikeId(project) ? project as Id<'projects'> : undefined;

  ask(api.workspaces.get, here);
  ask(api.workspaces.mine, {});
  ask(api.appearance.get, here);
  ask(badgeCounts, here);
  if (projectId) ask(api.sharing.project, { projectId });

  const asks = () => {
    ask(api.inbox.list, { ...here, done: false });
    ask(api.approvals.list, here);
    ask(api.runRequests.list, here);
    ask(api.inbox.handoffs, here);
  };
  /** What a box to write in needs. */
  const box = () => {
    ask(api.members.mentionable, here);
    ask(api.attachments.limits, {});
    ask(api.runLimits.availability, here);
    ask(api.runRequests.list, here);
  };
  const issue = (issueId: Id<'issues'>) => {
    ask(api.issues.get, { issueId });
    ask(api.issues.activity, { issueId, ...first(FIRST_ACTIVITY) });
    ask(api.attachments.issueFiles, { issueId });
    ask(api.reviews.list, { issueId });
    ask(api.runs.list, { ...here, issueId });
    ask(api.devmode.issuePins, { issueId });
    ask(api.github.issueLinks, { issueId });
    box();
  };

  if (projectId && !page) {
    // In the words of its Issues, so that going there waits for nothing.
    ask(api.issues.list, { projectId, closedLimit: CLOSED_PAGE });
    ask(api.whatChanged.status, { projectId });
    ask(api.whatsTrue.status, { projectId });
    ask(api.devmode.sites, { projectId });
    ask(api.github.forProject, { projectId });
    ask(api.docs.list, { ...here, projectId });
    ask(api.decisions.list, { ...here, projectId });
    ask(api.members.ofProject, { projectId });
    ask(api.runs.list, here);
  } else if (page === '' || page === 'today') {
    asks();
    ask(api.runs.list, here);
    ask(api.today.day, { ...here, date: dateBack(Date.now(), 0), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  } else if (page === 'inbox') {
    asks();
    ask(api.inbox.snoozed, here);
    box();
    // It opens on the first question, or on the newest thing when nothing is asked.
    const listed = had(api.inbox.list, { ...here, done: false })?.filter((i) => !i.older);
    const opened = listed?.find((i) => i.n.kind === 'question') ?? listed?.[0];
    if (opened) story(opened, ask);
  } else if (page === 'my-issues') {
    ask(api.issues.mine, here);
    const opened = rest.split('/')[2];
    if (isIdOf(opened, 'issues')) issue(opened as Id<'issues'>);
  } else if (page === 'issues' && projectId) {
    ask(api.issues.list, { projectId, closedLimit: CLOSED_PAGE });
    ask(api.inbox.list, { ...here, done: false });
    ask(api.github.forProject, { projectId });
    ask(api.github.proposals, { projectId });
    if (isIdOf(id, 'issues')) issue(id as Id<'issues'>);
  } else if (page === 'chat') {
    // Without a name it opens #general, which the workspace knows once it has been read.
    const channels = had(api.workspaces.get, here)?.channels.filter((c) => c.projectId === projectId);
    const channelId = looksLikeId(id) ? id as Id<'channels'> : (channels?.find((c) => c.name === 'general') ?? channels?.[0])?._id;
    if (channelId) {
      ask(api.messages.channel, { channelId });
      ask(api.messages.list, firstMessages(channelId));
    }
    if (projectId) ask(api.members.ofProject, { projectId });
    ask(api.runs.list, here);
    box();
  } else if (page === 'agents') {
    ask(api.members.list, here);
    ask(api.mcpOAuth.list, first(FIRST_AIS));
    // Not everyone may read these. Before the workspace has said who is here, a refusal costs less than a wait.
    const { role } = had(api.workspaces.get, here)?.me ?? { role: 'owner' };
    if (role === 'owner' || role === 'admin') ask(api.keys.list, here);
    if (role === 'owner') ask(api.keys.workspaceKeys, here);
  } else if (page === 'docs' && !id) {
    const shelf = { ...here, ...(projectId && { projectId }) };
    ask(api.library.page, { ...shelf, sort: 'edited', pictures: true, ...first(FIRST_ITEMS) });
    ask(api.library.page, { ...shelf, ...toReview });
    if (!projectId) ask(api.aboutMe.get, {});
    ask(api.decisions.list, { ...here, projectId: projectId ?? null, replaced: true });
  } else if (page === 'apps' && !id) {
    ask(api.library.page, { ...here, ...(projectId && { projectId }), kinds: ['app'], sort: 'edited', pictures: true, ...first(FIRST_ITEMS) });
  } else if (page === 'apps' && isIdOf(id, 'uiPages')) {
    ask(getAppPage, { pageId: id });
    ask(api.members.list, here);
    ask(api.members.mentionable, here);
  } else if (page === 'docs' && looksLikeId(id)) {
    ask(api.docs.get, { docId: id as Id<'docs'> });
    ask(api.prosemirror.getSnapshot, { id });
    ask(api.prosemirror.latestVersion, { id });
    ask(api.docs.mentionable, { docId: id as Id<'docs'> });
    ask(api.members.mentionable, here);
    ask(api.agents.archivedNames, here);
  } else if (page === 'databases' && isIdOf(id, 'databases')) {
    const databaseId = id as Id<'databases'>;
    ask(api.databases.open, { databaseId });
    ask(api.databaseTemplates.list, { databaseId });
    ask(api.databaseRelations.targets, { databaseId });
    ask(api.databaseImports.latest, { databaseId });
    ask(api.members.mentionable, here);
    ask(api.agents.archivedNames, here);
  } else if (page === 'boards' && looksLikeId(id)) ask(api.boards.load, { boardId: id as Id<'boards'> });
}
