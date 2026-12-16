/* How dev mode's Connect is approved on the KRNL OS that serves this page, as its public `/api/config` says
   (`devmodeHandoff`, krnl-api lib.rs `config` and the legacy server/handler.ts):
   - 'window': in the KRNL OS app's own window (the desktop app's core);
   - 'sign-in': by signing in, in the browser (the hosted app, or a server core);
   - 'app': not from a browser at all until the KRNL OS app is open (a core for one person with no window, such as
     krnl-serve started by hand: a browser cannot sign in to it).
   A KRNL OS that says nothing (one older than the flag, or one that did not answer) is taken to sign in, as before.
   No React here: the dev mode frame (embed/frame.ts) reads it too. */
export type HandoffMode = 'window' | 'sign-in' | 'app';

const MODES: readonly string[] = ['window', 'sign-in', 'app'];

/** The mode in a `/api/config` answer, or 'sign-in' when it names none. */
export function handoffModeOf(config: unknown): HandoffMode {
  const mode = (config as { devmodeHandoff?: unknown } | null)?.devmodeHandoff;
  return typeof mode === 'string' && MODES.includes(mode) ? (mode as HandoffMode) : 'sign-in';
}

/** Asks this page's own KRNL OS. 'sign-in' when it cannot say. */
export async function fetchHandoffMode(signal?: AbortSignal): Promise<HandoffMode> {
  try {
    const res = await fetch('/api/config', { cache: 'no-store', credentials: 'omit', signal });
    return handoffModeOf(res.ok ? await res.json() : null);
  } catch {
    return 'sign-in';
  }
}

/** What to do when this KRNL OS has no window to approve Connect in, and a browser cannot sign in to it. */
export const NO_APP_TITLE = 'Open the KRNL OS app';
export const NO_APP_LINE = 'Open the KRNL OS app on this computer, then press Connect again.';
/** The same, said before anyone presses Connect. */
export const NO_APP_BEFORE = 'Open the KRNL OS app on this computer before you press Connect.';
