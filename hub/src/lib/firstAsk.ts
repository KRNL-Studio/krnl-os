/* On a far line every answer is a wait. A page's first questions used to wait for the whole app: its code, its first drawing and its
   sign-in. So the page's first script, which trades the session for a token already (grant.ts), asks them as soon as it has one, while
   the app is on its way. The questions are the app's own (opens.ts), and its client takes the answers (src/backend/client.ts). */
import { getFunctionName } from 'convex/server';
import { api } from '../../shared/api';
import { questions } from './opens';

/** What was asked, from when there is a token, and the answers in the same order. No answer, or one that is no use, is a rejection: the app then asks for itself. */
export type FirstAsk = {
  calls: { path: string; args: object }[];
  answered: Promise<{ token: string; results: unknown[] }>;
};
type Page = Window & { __KRNL_FIRST_ASK__?: FirstAsk };

/** How long an answer may take before the app asks for itself. */
const MOST_MS = 15_000;

/** Asks what the page at `path` opens with, once `grant` has brought the token. What that is gets worked out then too: it takes the
 *  browser's calendar, which is slow the first time, and nothing has been drawn yet. */
export function askFirst(grant: Promise<Response>, path = '') {
  const calls: FirstAsk['calls'] = [];
  const read = (response: Response) => {
    if (!response.ok) throw new Error('No token');
    // Two parts of a page may ask the same.
    const asked = new Set<string>();
    const ask: Parameters<typeof questions>[2] = (ref, args) => {
      const call = { path: getFunctionName(ref), args };
      const key = JSON.stringify(call);
      if (!asked.has(key)) calls.push(call);
      asked.add(key);
    };
    // At once, so the list is there before the app has read the token.
    questions({}, path, ask);
    // Nothing for a page outside a workspace.
    if (calls.length) ask(api.users.me, {});
    return response.clone().json() as Promise<{ accessToken: string }>;
  };
  const answered = grant.then(read).then(async ({ accessToken: token }) => {
    if (!calls.length) return { token, results: [] };
    const response = await fetch('/api/rpc', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${token}` },
      body: JSON.stringify({ calls: calls.map((call) => ({ kind: 'query', ...call })) }),
      signal: AbortSignal.timeout(MOST_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return { token, results: ((await response.json()) as { results: unknown[] }).results };
  });
  // Whoever takes it hears of a failure.
  answered.catch(() => {});
  (window as Page).__KRNL_FIRST_ASK__ = { calls, answered };
}

/** What the first script asked, once. */
export function takeFirstAsk(): FirstAsk | undefined {
  if (typeof window === 'undefined') return;
  const page = window as Page;
  const asked = page.__KRNL_FIRST_ASK__;
  delete page.__KRNL_FIRST_ASK__;
  return asked;
}
