// Tells the server about an error a boundary caught (convex/clientErrors.ts), so a crash someone
// meets is not only in their console. Only the error's own message and the page are sent: no stack,
// no component tree, nothing from the page. The server scrubs both again before it keeps them.
//
// It never throws. A missing page has its own recovery, but a background import fails silently.
// Report that cause once across routes and keep the same overall limit.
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

// A reload starts a new module but keeps the tab. Only keep a digest of the cause there.
async function alreadyReported(message: string) {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));
    const key = `atlas.backgroundError.${new Uint8Array(digest).join('.')}`;
    if (sessionStorage.getItem(key)) return true;
    sessionStorage.setItem(key, '1');
  } catch {
    // Without storage or Web Crypto the in-memory limit still holds.
  }
  return false;
}

export async function reportClientError(
  error: unknown,
  path = window.location.pathname,
  source: 'page' | 'background' = 'page',
): Promise<void> {
  try {
    if ((source === 'page' && isChunkError(error)) || error instanceof ConvexError) return;
    const message = (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(
      0,
      MESSAGE_LIMIT,
    );
    const key = source === 'background' ? message : `${path}\n${message}`;
    if (sent.has(key) || sent.size >= MAX_PER_PAGE) return;
    sent.add(key);
    if (source === 'background' && await alreadyReported(message)) return;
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
