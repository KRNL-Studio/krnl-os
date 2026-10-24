// Tells the server about an error a boundary caught (convex/clientErrors.ts), so a crash someone
// meets is not only in their console. Only the error's own message and the page are sent: no stack,
// no component tree, nothing from the page. The server scrubs both again before it keeps them.
//
// It stays out of the way. It never throws, sends nothing for errors that are not bugs (a stale tab
// after a deploy, an error a function raised on purpose), and sends each error once and at most a few
// in a page's life.
import { ConvexError } from 'convex/values';
import { isChunkError } from './chunkReload';

const MAX_PER_PAGE = 5;
const MESSAGE_LIMIT = 500;
const sent = new Set<string>();
let fetchToken: (() => Promise<string | null | undefined>) | null = null;

/** Lets a report say who sent it, so the server limits each person on their own and can tell which
 *  workspace it came from. Set when someone signs in, cleared when they sign out. */
export function setErrorReportAuth(next: (() => Promise<string | null | undefined>) | null) {
  fetchToken = next;
}

/** For tests: forget what this page has already sent. */
export const resetErrorReports = () => sent.clear();

/** The workspace in a path such as `/w/<id>/docs`. The server only keeps it for a member. */
const workspaceIn = (path: string) => /^\/w\/([^/?#]+)/.exec(path)?.[1];

export async function reportClientError(error: unknown, path = window.location.pathname): Promise<void> {
  try {
    if (isChunkError(error) || error instanceof ConvexError) return;
    const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
      0,
      MESSAGE_LIMIT,
    );
    const key = `${path}\n${message}`;
    if (sent.has(key) || sent.size >= MAX_PER_PAGE) return;
    sent.add(key);
    const token = await fetchToken?.().catch(() => null);
    const workspaceId = workspaceIn(path);
    await fetch(`${(import.meta.env.VITE_ATLAS_API_URL || '').replace(/\/+$/, '')}/api/client-error`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ message, route: path, ...(workspaceId ? { workspaceId } : {}) }),
      // The page may be about to go.
      keepalive: true,
    });
  } catch {
    // A report that cannot be sent is not worth a second error.
  }
}
