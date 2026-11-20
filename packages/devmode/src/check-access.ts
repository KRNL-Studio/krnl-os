import type { TestAccount, TestIdentity } from './identities.js';

export type Access = 'allow' | 'deny';

export interface AccessCheck {
  /** Paths to try, e.g. ["/", "/app", "/admin"]. */
  pages: string[];
  /** What should happen. `identity` is null for someone signed out. */
  expect: (identity: TestIdentity | null, page: string) => Access;
  /**
   * Request headers (usually a Cookie) that make a request as this test account. Called once for each account in
   * a run, one account at a time, and its answer used for every page, so it can sign in (and cost something)
   * without being asked 20 times.
   */
  sessionFor: (account: TestAccount) => HeadersInit | Promise<HeadersInit>;
  /**
   * How a response reads. By default 2xx is allowed; 3xx, 401, 403 and 404 are denied;
   * anything else is an error. Override it when, say, a denied page redirects to /login
   * but an allowed one redirects elsewhere.
   */
  classify?: (response: Response, page: string) => Access | 'error';
}

export interface AccessResult {
  identity: string | null;
  page: string;
  expected: Access;
  actual: Access | 'error';
  status: number;
  location?: string;
}

export interface AccessReport {
  results: AccessResult[];
  mismatches: AccessResult[];
}

export function defaultClassify(response: Response): Access | 'error' {
  if (response.status >= 200 && response.status < 300) return 'allow';
  if (response.status >= 300 && response.status < 400) return 'deny';
  if ([401, 403, 404].includes(response.status)) return 'deny';
  return 'error';
}

/**
 * Tries every test account (and someone signed out) on every page, and lists what didn't match. A page is asked
 * for with `redirect: 'manual'` and only its status and `Location` are read: the body is never read or cancelled,
 * and nothing waits on it (waiting on a body's `cancel()` hangs in some route handlers). The request is aborted once
 * the headers are in, which frees the connection.
 */
export async function checkAccess(
  check: AccessCheck,
  options: { origin: string; accounts: TestAccount[]; fetch?: typeof fetch; concurrency?: number },
): Promise<AccessReport> {
  const doFetch = options.fetch ?? fetch;
  const classify = check.classify ?? defaultClassify;
  const who: (TestAccount | null)[] = [null, ...options.accounts];
  // One session for each account, for the whole run, asked for one at a time: each may sign in.
  const sessions = new Map<TestAccount | null, HeadersInit>([[null, {}]]);
  for (const account of options.accounts) sessions.set(account, await check.sessionFor(account));
  const jobs = who.flatMap((account) => check.pages.map((page) => ({ account, page })));
  const results: AccessResult[] = new Array(jobs.length);

  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      const { account, page } = jobs[i]!;
      const stop = new AbortController();
      try {
        const response = await doFetch(new URL(page, options.origin), { headers: sessions.get(account), redirect: 'manual', signal: stop.signal });
        const location = response.headers.get('location');
        results[i] = {
          identity: account?.identity.id ?? null,
          page,
          expected: check.expect(account?.identity ?? null, page),
          actual: classify(response, page),
          status: response.status,
          ...(location !== null ? { location } : {}),
        };
      } finally {
        stop.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? 4, jobs.length) }, worker));

  return { results, mismatches: results.filter((r) => r.actual !== r.expected) };
}
