/* The dev mode approval in the desktop app (krnl-api mcp_handoff/devmode.rs, docs/devmode.md). The approval popup
   opens in the person's browser, which is never signed in to the desktop app's core and never gets its launch token.
   So the popup asks the core to show the request in the app's own window, where the person approves it, and waits
   for the browser's token to come back. It is the MCP connection's hand-off (hub/desktop/authkit.tsx), for dev mode. */
import type { DevmodeRequest } from './connectRequest';

const HANDOFF = '/api/native/devmode-handoff';
const POLL_HEADER = 'X-KRNL-Devmode-Poll';
/** The core keeps a request ten minutes, and an answer one more. */
const WAIT_MS = 11 * 60_000;
const POLL_MS = 1000;
const POLL_TIMEOUT = 3000;
const FAILED_POLLS = 3;
const ASK_TIMEOUT = 10_000;
const HERE: RequestInit = { cache: 'no-store', credentials: 'omit', mode: 'same-origin', redirect: 'error' };
const NOT_OPENED = 'KRNL OS could not open this request. Press Connect on the site again.';
const NOT_ANSWERED = 'KRNL OS could not finish this request. Try again.';

type Reply = Record<string, unknown> | null;

/** The app window's launch token, which only the desktop app's own windows carry. */
function launchToken(): string | undefined {
  return typeof window === 'undefined'
    ? undefined
    : (window as { __KRNL_LOCAL__?: { token?: string } }).__KRNL_LOCAL__?.token;
}

/** Whether this page is in the desktop app's own window, which answers requests rather than making them. */
export const inAppWindow = () => !!launchToken();

const stopped = () => new DOMException('The page stopped waiting.', 'AbortError');

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(stopped());
    const stop = () => {
      clearTimeout(timer);
      reject(stopped());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

async function ask(
  path: string,
  init: RequestInit,
  timeout = ASK_TIMEOUT,
): Promise<{ ok: boolean; status: number; body: Reply }> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (init.signal?.aborted) stop();
  else init.signal?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, timeout);
  try {
    const response = await fetch(path, { ...HERE, ...init, signal: controller.signal });
    const body = (await response.json().catch(() => null)) as unknown;
    return {
      ok: response.ok,
      status: response.status,
      body: body && typeof body === 'object' ? (body as Record<string, unknown>) : null,
    };
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener('abort', stop);
  }
}

const errorOf = (body: Reply) => body?.error as { code?: unknown; message?: unknown } | undefined;

/** Why a start was refused: another request is open, the request is not one the core knows, or the window could
 *  not be shown (or the core did not answer), which is worth trying again. */
export type Refused = { refused: 'busy' | 'invalid' | 'unavailable'; message: string };
export type Started = { id: string } | Refused | 'no-window';

/**
 * From the popup in a browser: ask the core to show this request in the app's window. 'no-window' means this core
 * has none (a server, or a core started by hand), so the browser signs in as it always has.
 */
export async function startHandoff(request: DevmodeRequest): Promise<Started> {
  try {
    const { ok, status, body } = await ask(HANDOFF, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ site: request.site, origin: request.origin }),
    });
    if (ok && body?.ok === true && typeof body.id === 'string') return { id: body.id };
    const error = errorOf(body);
    // A core always answers in JSON; a server older than the hand-off has no such route.
    if (error?.code === 'no_window' || (status === 404 && !body)) return 'no-window';
    const message = typeof error?.message === 'string' ? error.message : NOT_OPENED;
    if (error?.code === 'busy' && status === 409) return { refused: 'busy', message };
    if (error?.code === 'bad_request') return { refused: 'invalid', message };
    return { refused: 'unavailable', message };
  } catch {
    // Offline or refused.
  }
  return { refused: 'unavailable', message: NOT_OPENED };
}

export type Outcome = { token: string } | 'denied' | 'gone' | 'unavailable';

/** From the popup: wait for the answer given in the app's window. A token comes once. */
export async function waitForHandoff(id: string, signal: AbortSignal): Promise<Outcome> {
  const until = performance.now() + WAIT_MS;
  let failed = 0;
  while (performance.now() < until) {
    await pause(POLL_MS, signal);
    try {
      const { ok, body } = await ask(`${HANDOFF}/poll`, { headers: { [POLL_HEADER]: id }, signal }, POLL_TIMEOUT);
      if (signal.aborted) throw stopped();
      if (ok && body?.state === 'done' && typeof body.token === 'string') return { token: body.token };
      if (ok && body?.state === 'denied') return 'denied';
      if (body?.state === 'gone') return 'gone';
      if (ok && body?.state === 'waiting') {
        failed = 0;
        continue;
      }
    } catch {
      // Keep waiting through a missed poll.
      if (signal.aborted) throw stopped();
    }
    if (++failed === FAILED_POLLS) return 'unavailable';
  }
  return 'gone';
}

/** From the app's window: the request it was opened for, or null once it has ended. */
export async function pendingHandoff(review: string, signal: AbortSignal): Promise<DevmodeRequest | null> {
  const token = launchToken();
  if (!token) return null;
  try {
    const { ok, body } = await ask(HANDOFF, { headers: { Authorization: `Bearer ${token}` }, signal });
    return ok && body?.review === review && typeof body.site === 'string' && typeof body.origin === 'string'
      ? { site: body.site, origin: body.origin }
      : null;
  } catch {
    return null;
  }
}

/** From the app's window: approve, which makes the browser's token as this app's person, or cancel. */
export async function answerHandoff(
  review: string,
  decision: 'approve' | 'deny',
): Promise<'done' | 'gone' | { message: string }> {
  const token = launchToken();
  if (!token) return { message: NOT_ANSWERED };
  try {
    const { ok, body } = await ask(`${HANDOFF}/${encodeURIComponent(review)}/done`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    });
    if (ok && body?.ok === true) return 'done';
    const error = errorOf(body);
    if (error?.code === 'gone' || error?.code === 'answered') return 'gone';
    if (typeof error?.message === 'string') return { message: error.message };
  } catch {
    // Offline or refused.
  }
  return { message: NOT_ANSWERED };
}
