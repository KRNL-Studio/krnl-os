/** A dev mode approval request (/connect/devmode?site=…&origin=…), opened by the dev mode frame. */
export type DevmodeRequest = { site: string; origin: string };

export function parseDevmodeRequest(search: string): DevmodeRequest | null {
  if (search.length > 2048) return null;
  const params = new URLSearchParams(search);
  const site = params.get('site') ?? '';
  const origin = params.get('origin') ?? '';
  if (!/^[a-z0-9]{16,40}$/.test(site)) return null;
  try {
    if (new URL(origin).origin !== origin) return null;
  } catch {
    return null;
  }
  return { site, origin };
}

// Kept through sign-in, which may leave the page, like an MCP request (src/agents/mcpRequest.ts).
const PENDING_KEY = 'atlas.pendingDevmode';
export function savePendingDevmode(search: string): boolean {
  if (!parseDevmodeRequest(search)) return false;
  try {
    sessionStorage.setItem(PENDING_KEY, JSON.stringify({ search, expiresAt: Date.now() + 10 * 60_000 }));
    return true;
  } catch {
    return false;
  }
}
export function takePendingDevmode(): string | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    if (!raw) return null;
    const pending = JSON.parse(raw) as { search?: unknown; expiresAt?: unknown };
    return typeof pending.search === 'string' &&
      typeof pending.expiresAt === 'number' &&
      pending.expiresAt > Date.now() &&
      parseDevmodeRequest(pending.search)
      ? `/connect/devmode${pending.search.startsWith('?') ? pending.search : `?${pending.search}`}`
      : null;
  } catch {
    return null;
  }
}

/** The dev mode frame that opened this popup, if it did: same origin and the frame's own page. */
export function openerFrame(): Window | null {
  try {
    const opener = window.opener as Window | null;
    return opener &&
      opener.location.origin === window.location.origin &&
      opener.location.pathname === '/api/devmode/frame'
      ? opener
      : null;
  } catch {
    // Another origin opened this page: not the frame.
    return null;
  }
}
