import { checkAccess, type AccessCheck } from './check-access.js';
import {
  confirmTestAccount,
  NotATestAccount,
  type TestAccount,
  type TestAccountGuard,
  type TestIdentity,
} from './identities.js';
import { passVerifier, type Pass, type PassIssuer } from './pass.js';
import { memoryReplayStore, type ReplayStore } from './replay.js';

/** A one-click state for a test account, e.g. "Has a story" or "Reset to scratch". */
export interface Scenario {
  id: string;
  label: string;
  description?: string;
  /** Wipe and seed the account. It is always a confirmed test account. */
  run: (account: TestAccount, pass: Pass) => Promise<void>;
}

export interface DevmodeConfig {
  /**
   * This app's origin, exactly as browsers send it, e.g. https://app.example.com, or a list of them (production,
   * staging, a preview address). A pass names one, and it is matched exactly against each: no wildcards, and no
   * origin that is not listed. Requests that change something must come from the origin the pass names.
   */
  origin: string | readonly string[];
  /** The KRNL OS dev mode site this app is registered as. */
  site: string;
  krnl: PassIssuer;
  /** Where the handler is mounted. Default `/krnl-devmode`. */
  basePath?: string;
  identities: TestIdentity[];
  isTestAccount: TestAccountGuard;
  /** Start a session as the account. Return the headers to send back, usually Set-Cookie. */
  signInAs: (account: TestAccount, request: Request, pass: Pass) => Promise<HeadersInit>;
  scenarios?: Scenario[];
  access?: AccessCheck;
  /** Used by the access check. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /**
   * Where passes already used are remembered, so each is accepted once. The default is this server's memory
   * (`memoryReplayStore`), which is right for one long-running server. An app on several servers or serverless
   * instances must pass a store they share, or a pass can be used once on each.
   */
  replay?: ReplayStore;
}

const NO_STORE = { 'cache-control': 'no-store' };

/** The same answer for every route, valid or not, to anyone without a pass. */
const notFound = () => new Response('Not found', { status: 404, headers: NO_STORE });

const json = (body: unknown, status = 200, extra?: HeadersInit) => {
  const headers = new Headers(extra);
  headers.set('content-type', 'application/json');
  headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
};

/**
 * One route handler for everything dev mode does in the app. Mount it at `basePath` and
 * pass it the standard Request; it works in Next.js route handlers, Hono, Workers and Node 20+.
 *
 *   GET  {base}               what this app offers: identities, scenarios, access pages
 *   POST {base}/sign-in       { identity }            sign in as a test account
 *   POST {base}/scenario      { scenario, identity }  put a test account in a known state
 *   POST {base}/check-access                          try every identity on every page
 */
export function createDevmodeHandler(config: DevmodeConfig): (request: Request) => Promise<Response> {
  const origins = [...new Set((typeof config.origin === 'string' ? [config.origin] : config.origin).map((o) => new URL(o).origin))];
  if (origins.length === 0) throw new Error('createDevmodeHandler needs at least one origin');
  const replay = config.replay ?? memoryReplayStore();
  const base = (config.basePath ?? '/krnl-devmode').replace(/\/+$/, '');
  const verify = passVerifier({ krnl: config.krnl, origin: origins, site: config.site });
  const identities = new Map(config.identities.map((i) => [i.id, i]));
  const scenarios = new Map((config.scenarios ?? []).map((s) => [s.id, s]));

  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) return notFound();
    const route = url.pathname.slice(base.length).replace(/\/+$/, '') || '/';

    const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1];
    const pass = token ? await verify(token) : null;
    if (!pass) return notFound();
    // Each pass once. A store that fails fails the request (the error goes to the app's own handling), never open.
    if (await replay.seen(pass.jti, pass.expiresAt)) return notFound();

    if (request.method === 'GET' && route === '/') {
      return json({
        site: config.site,
        identities: config.identities.map(({ id, label, description }) => ({ id, label, description })),
        scenarios: [...scenarios.values()].map(({ id, label, description }) => ({ id, label, description })),
        access: config.access ? { pages: config.access.pages } : null,
      });
    }
    if (request.method !== 'POST') return notFound();
    // Signing in sets cookies, so it only answers the app's own page: the one the pass was signed for.
    if (request.headers.get('origin') !== pass.origin) return json({ error: 'Wrong origin' }, 403);

    try {
      if (route === '/sign-in') {
        const body = await readBody(request);
        const identity = identities.get(String(body.identity));
        if (!identity) return json({ error: 'Unknown identity' }, 400);
        const account = await confirmTestAccount(identity, config.isTestAccount);
        return json({ ok: true, identity: identity.id }, 200, await config.signInAs(account, request, pass));
      }
      if (route === '/scenario') {
        const body = await readBody(request);
        const scenario = scenarios.get(String(body.scenario));
        const identity = identities.get(String(body.identity));
        if (!scenario || !identity) return json({ error: 'Unknown scenario or identity' }, 400);
        await scenario.run(await confirmTestAccount(identity, config.isTestAccount), pass);
        return json({ ok: true });
      }
      if (route === '/check-access' && config.access) {
        const accounts = await Promise.all(config.identities.map((i) => confirmTestAccount(i, config.isTestAccount)));
        return json(await checkAccess(config.access, { origin: pass.origin, accounts, fetch: config.fetch }));
      }
    } catch (error) {
      if (error instanceof NotATestAccount) return json({ error: error.message }, 403);
      if (error instanceof BadBody) return json({ error: 'Expected a JSON object' }, 400);
      throw error;
    }
    return notFound();
  };
}

class BadBody extends Error {}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadBody();
  return body as Record<string, unknown>;
}
