import { api } from '../../convex/_generated/api';
import { isIdOf } from './ids';

/** A prefetch that fails (offline, or a file gone after a deploy) is dropped: nothing asked for the page yet, and a
 *  reload for it could throw away what someone is typing. Opening the page asks again, and that failure is heard. */
const warm = (load: Promise<unknown>) => void load.catch(() => {});

/** Start loading a heavy page's code before it is opened (on hover, focus or arrival at its list). */
let docs = false;
let boards = false;

export function prefetchDocs() {
  if (docs) return;
  docs = true;
  // Opening a doc loads these one after another, so ask for all three now.
  warm(import('@/docs/DocPage'));
  warm(import('@/docs/DocEditor'));
  warm(import('@/docs/BlockNoteRender'));
}

export function prefetchBoards() {
  if (boards) return;
  boards = true;
  warm(import('@/boards/BoardPage'));
}

export const prefetchFor: Record<string, ((path?: string) => void) | undefined> = { docs: prefetchDocs, boards: prefetchBoards };

/** Load the page a path will open, ahead of the click. Only the one page, never the lot. */
export function prefetchRoute(path: string) {
  // A signed-in visit to / lands on the inbox; any other path outside /w/ is a public page.
  if (path === '/') { warm(import('@/inbox/Inbox')); return; }
  const workspace = /^\/w\/[^/]+(?:\/|$)/.exec(path);
  if (!workspace) return;
  // A page inside a project opens through the project's page, which is code of its own: warming
  // only the board under it left the project's page to load after the shell, then the board (KOB-83).
  const inProject = /^\/w\/[^/]+\/p\/[^/]+/.test(path);
  if (inProject) warm(import('@/pages/Project'));
  // A page or board link (also inside a project) loads its editor or canvas, the slow part.
  if (/\/databases\/[^/]+/.test(path)) { warm(import('@/databases/DatabasePage')); return; }
  if (/\/docs\/[^/]+/.test(path)) return prefetchDocs();
  if (/\/apps\/[^/]+/.test(path)) { warm(import('@/appPages/AppPageRoute')); return; }
  if (/\/boards\/[^/]+/.test(path)) return prefetchBoards();
  const page = path.slice(workspace[0].length).split('/')[0];
  if (page === '' || page === 'inbox') warm(import('@/inbox/Inbox'));
  else if (page === 'chat') warm(import('@/chat/ChatPage'));
  else if (page === 'my-issues') warm(import('@/issues/MyIssues'));
  else if (page === 'agents') warm(import('@/agents/AgentsPage'));
  else if (page === 'settings') warm(import('@/pages/Settings'));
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
