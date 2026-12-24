/* A hosted core trades the browser's session cookie for a short access token, and answers nothing without one
   (desktop/authkit.tsx). So the page's first script asks for it (src/theme/start.ts) while the app's code is still
   on its way, and the app takes that answer. */
const MARK = 'krnl.grant';
type Page = Window & { __KRNL_GRANT__?: Promise<Response> };

export const askGrant = (headers: Record<string, string> = {}) =>
  fetch('/api/auth/token', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    mode: 'same-origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: '{}',
  });

/** Only where this browser got one last time: no other page has a session to trade. */
export function askGrantEarly(): Promise<Response> | undefined {
  try {
    if (localStorage.getItem(MARK) !== '1') return;
  } catch {
    return;
  }
  const grant = askGrant();
  // Whoever takes it hears of a failure.
  grant.catch(() => {});
  (window as Page).__KRNL_GRANT__ = grant;
  return grant;
}

/** The answer asked for early, once. */
export function earlyGrant() {
  const page = window as Page;
  const grant = page.__KRNL_GRANT__;
  delete page.__KRNL_GRANT__;
  return grant;
}

/** Another tab of this browser has signed in. */
export const grantedElsewhere = (e: StorageEvent) => e.key === MARK && e.newValue === '1';

export function markGrant(on: boolean) {
  try {
    if (on) localStorage.setItem(MARK, '1');
    else localStorage.removeItem(MARK);
  } catch {
    /* storage blocked: the app asks once it has started */
  }
}
