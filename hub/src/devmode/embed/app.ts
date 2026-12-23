/* The app's own dev mode: @krnl/devmode (packages/devmode), mounted in the app at `mount`
   (default /krnl-devmode). The overlay calls it from the app's page, so the requests are
   same-origin and a sign-in's cookie lands on the app. Each one carries a pass KRNL OS signed
   for this member, site and origin (asked for through the frame, one for each call, because the
   app takes each pass once); without one, every route is a 404. No DOM here: the panel (panel.ts)
   draws it, and tests/devmode-panel.test.ts drives it against the real package. */
export const DEFAULT_MOUNT = '/krnl-devmode';

export type Identity = { id: string; label: string; description?: string };
export type Scenario = { id: string; label: string; description?: string };
/** What the app offers: GET {mount}. */
export type Offer = { site: string; identities: Identity[]; scenarios: Scenario[]; access: { pages: string[] } | null };

export type Access = 'allow' | 'deny';
export type AccessResult = {
  identity: string | null;
  page: string;
  expected: Access;
  actual: Access | 'error';
  status: number;
  location?: string;
};
export type AccessReport = { results: AccessResult[]; mismatches: AccessResult[] };

/** `missing`: nothing answered (no handler, or it refused the pass, which looks the same, or the
 *  app's own page came back instead).
 *  `refused`: the app said no, e.g. not a test account. `failed`: anything else. */
export class AppError extends Error {
  constructor(
    readonly code: 'missing' | 'refused' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

/** A path on this origin, never another host: `//evil.test` and `https://…` are refused. */
export function cleanMount(value: string | undefined): string {
  const m = (value ?? '').trim().replace(/\/+$/, '');
  return /^\/[A-Za-z0-9._~\-/]*$/.test(m) && !m.startsWith('//') ? m : DEFAULT_MOUNT;
}

export function appDevmode(opts: {
  mount: string;
  /** A pass KRNL OS signs now. Every call to the app gets its own: the app accepts each pass once (its `jti`). */
  pass: () => Promise<string>;
  fetch?: typeof fetch;
}) {
  const mount = cleanMount(opts.mount);
  const doFetch = opts.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

  async function send<T>(path: string, body?: Record<string, unknown>): Promise<T> {
    const res = await doFetch(`${mount}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${await opts.pass()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const json = /^application\/json\b/.test(res.headers.get('content-type') ?? '');
    const answer = json ? ((await res.json().catch(() => null)) as (T & { error?: string }) | null) : null;
    // An app that serves its own page for any path (most single-page apps) answers 200 with HTML.
    if (res.status === 404 || (res.ok && !answer)) throw new AppError('missing', `Nothing answered at ${mount}`);
    if (res.status === 403) throw new AppError('refused', answer?.error ?? 'The app refused');
    if (!res.ok || !answer) throw new AppError('failed', answer?.error ?? `The app answered ${res.status}`);
    return answer;
  }

  return {
    mount,
    offer: () => send<Offer>(''),
    signIn: (identity: string) => send<{ ok: true; identity: string }>('/sign-in', { identity }),
    scenario: (scenario: string, identity: string) => send<{ ok: true }>('/scenario', { scenario, identity }),
    checkAccess: () => send<AccessReport>('/check-access', {}),
  };
}

export type Cell = AccessResult & { ok: boolean };

/** The access report as a table: someone signed out, then each identity, down; the pages across. */
export function accessGrid(offer: Offer, report: AccessReport) {
  const pages = offer.access?.pages ?? [...new Set(report.results.map((r) => r.page))];
  const who: { id: string | null; label: string }[] = [
    { id: null, label: 'Signed out' },
    ...offer.identities.map((i) => ({ id: i.id, label: i.label })),
  ];
  const rows = who
    .map((w) => ({
      ...w,
      cells: pages.map((page) => {
        const r = report.results.find((x) => x.identity === w.id && x.page === page);
        return r ? { ...r, ok: r.actual === r.expected } : null;
      }),
    }))
    .filter((row) => row.cells.some(Boolean));
  const checked = report.results.length;
  return { pages, rows, checked, wrong: report.mismatches.length };
}

/** "New user on /admin: should be refused, got in (200)". */
export function describeResult(r: AccessResult, label: string) {
  const want = r.expected === 'allow' ? 'should get in' : 'should be refused';
  const got =
    r.actual === 'error' ? `the page failed (${r.status})` : r.actual === 'allow' ? `got in (${r.status})` : `was refused (${r.status}${r.location ? ` to ${r.location}` : ''})`;
  return `${label} on ${r.page}: ${want}, ${got}`;
}
