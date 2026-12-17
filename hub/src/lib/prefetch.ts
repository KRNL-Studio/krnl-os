import { api } from '../../convex/_generated/api';
import { isIdOf } from './ids';
import * as pages from './lazyPages';

/** Opening a doc loads these one after another, so ask for all three now. */
export function prefetchDocs() {
  pages.DocPage.prefetch();
  pages.DocEditor.prefetch();
  pages.BlockNoteRender.prefetch();
}

export function prefetchBoards() {
  pages.BoardRoute.prefetch();
}

/** The project page: its own code, under every page of a project. Not when the person has asked the browser to
 *  save data: it is fetched when the page opens instead. */
export function prefetchProject() {
  if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
  pages.ProjectPage.prefetch();
}

export const prefetchFor: Record<string, ((path?: string) => void) | undefined> = {
  docs: prefetchDocs,
  boards: prefetchBoards,
};

/** Load the page a path will open, ahead of the click. Only the one page, never the lot. */
export function prefetchRoute(path: string) {
  // A signed-in visit to / lands on the inbox; any other path outside /w/ is a public page.
  if (path === '/') {
    pages.Inbox.prefetch();
    return;
  }
  const workspace = /^\/w\/[^/]+(?:\/|$)/.exec(path);
  if (!workspace) return;
  // A page inside a project opens through the project's page, which is code of its own: warming
  // only the board under it left the project's page to load after the shell, then the board (KOB-83).
  const inProject = /^\/w\/[^/]+\/p\/[^/]+/.test(path);
  if (inProject) prefetchProject();
  // A page or board link (also inside a project) loads its editor or canvas, the slow part.
  if (/\/databases\/[^/]+/.test(path)) {
    pages.DatabasePage.prefetch();
    return;
  }
  if (/\/docs\/[^/]+/.test(path)) return prefetchDocs();
  if (/\/apps\/[^/]+/.test(path)) {
    pages.AppPageRoute.prefetch();
    return;
  }
  if (/\/boards\/[^/]+/.test(path)) return prefetchBoards();
  const page = path.slice(workspace[0].length).split('/')[0];
  if (page === '' || page === 'inbox') pages.Inbox.prefetch();
  else if (page === 'chat') pages.WorkspaceChat.prefetch();
  else if (page === 'my-issues') pages.MyIssues.prefetch();
  else if (page === 'agents') pages.AgentsPage.prefetch();
  else if (page === 'settings') pages.Settings.prefetch();
}

type Prefetcher = { prefetch?: (ref: unknown, args: unknown) => void };

/** Ask for the data a link opens as one batch, right after sign-in, rather than one
 *  request per component as each mounts under the one before it. */
export function prefetchData(client: unknown, path: string) {
  const prefetch = (client as Prefetcher).prefetch?.bind(client);
  if (!prefetch) return;
  const ws = /^\/w\/([^/]+)/.exec(path)?.[1];
  if (!ws) return;
  // Only a workspace's id: both backends refuse any other with an error, and the Shell shows Not found without asking.
  if (isIdOf(ws, 'workspaces')) prefetch(api.workspaces.get, { workspaceId: ws });
  const database = /\/databases\/([^/?#]+)/.exec(path)?.[1];
  if (database) prefetch(api.databases.open, { databaseId: database });
  const doc = /\/docs\/([^/?#]+)/.exec(path)?.[1];
  if (doc) {
    prefetch(api.docs.get, { docId: doc });
    prefetch(api.prosemirror.getSnapshot, { id: doc });
    prefetch(api.prosemirror.latestVersion, { id: doc });
  }
  const board = /\/boards\/([^/?#]+)/.exec(path)?.[1];
  if (board) prefetch(api.boards.load, { boardId: board });
}
