// Both the project page and the embedded frame ask how to approve Connect.
// Older cores omit this setting. Keep their sign-in flow.
import { isMac } from '../lib/keys';

export type HandoffMode = 'window' | 'sign-in' | 'app';

/** The mode in a `/api/config` answer, or 'sign-in' when it names none. */
export function handoffModeOf(config: unknown): HandoffMode {
  const mode = (config as { devmodeHandoff?: unknown } | null)?.devmodeHandoff;
  return mode === 'window' || mode === 'app' ? mode : 'sign-in';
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

/** Where the app runs, as spec 6.6 names it. */
const here = isMac ? 'this Mac' : 'this computer';

/** What to do when this KRNL OS has no window to approve Connect in, and a browser cannot sign in to it. */
export const NO_APP_TITLE = 'The KRNL OS app is not open';
export const NO_APP_LINE = `Open the KRNL OS app on ${here}, then press Connect again.`;
/** The same, said before anyone presses Connect. */
export const NO_APP_BEFORE = `To connect a site, open the KRNL OS app on ${here} first.`;
