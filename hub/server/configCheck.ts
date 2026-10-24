// Is production configured? One check, used twice: by `npm run deploy` before anything is deployed
// (scripts/check-config.ts, on the variables in the deploying shell), and by a running server at
// /api/health?deep=1 (on its own variables). Missing or stale config should stop a deploy, not
// reach people as an error on a page.
//
// Every problem is one plain sentence that names the variable and what to do. A value is never
// printed: several of these are secrets.
import { DevmodeKeysError, devmodeKeys } from '../convex/lib/devmodePass';
import { approvedOrigins, isHttpsOrigin } from '../convex/lib/whatChanged';

type Env = Record<string, string | undefined>;

/** Needed everywhere the app runs (production and preview), with what each is for. */
const REQUIRED: [name: string, purpose: string][] = [
  ['ATLAS_DATABASE_URL', 'the database connection'],
  ['ATLAS_TOPIC_SECRET', 'signing the live-update channel names'],
  ['CRON_SECRET', 'letting the scheduled jobs and the deep health check in'],
  ['WORKOS_CLIENT_ID', 'checking sign-in tokens'],
  ['WORKOS_API_KEY', 'sign-in'],
  ['SUPABASE_URL', 'live updates'],
  ['SUPABASE_PUBLISHABLE_KEY', 'live updates'],
  ['VITE_SUPABASE_URL', 'live updates in the browser'],
  ['VITE_SUPABASE_PUBLISHABLE_KEY', 'live updates in the browser'],
  ['ATLAS_REALTIME_JWT_SECRET', 'passes for live updates'],
];

/** Needed on production only. */
const REQUIRED_IN_PRODUCTION: [name: string, purpose: string][] = [
  ['ATLAS_PUBLIC_URL', 'the address KRNL OS is served at, such as https://os.krnl.studio'],
  ['WHAT_CHANGED_ENCRYPTION_KEY', 'keeping what changed? credentials safe, so a project can link a product'],
];

const ORIGIN_CHECK_MS = 5000;

export type ConfigCheckOptions = {
  /** For tests. */
  fetch?: typeof fetch;
  /** How long a what changed? origin has to answer. */
  originTimeoutMs?: number;
};

/** What is wrong with this configuration. Empty when it is ready. */
export async function checkConfig(env: Env, opts: ConfigCheckOptions = {}): Promise<string[]> {
  const problems: string[] = [];
  const production = env.VERCEL_ENV !== 'preview' && env.VERCEL_ENV !== 'development';
  const has = (name: string) => !!env[name]?.trim();

  for (const [name, purpose] of production ? [...REQUIRED, ...REQUIRED_IN_PRODUCTION] : REQUIRED)
    if (!has(name)) problems.push(`${name} is not set. It is for ${purpose}.`);

  if (has('ATLAS_DATABASE_URL') && !/^postgres(ql)?:\/\//.test(env.ATLAS_DATABASE_URL!.trim()))
    problems.push('ATLAS_DATABASE_URL is not a Postgres address (it should start with postgresql://).');
  if (has('ATLAS_PUBLIC_URL') && !isHttpsAddress(env.ATLAS_PUBLIC_URL!))
    problems.push('ATLAS_PUBLIC_URL must be an https address, such as https://os.krnl.studio.');
  if (has('WHAT_CHANGED_ENCRYPTION_KEY') && Buffer.from(env.WHAT_CHANGED_ENCRYPTION_KEY!, 'base64').length !== 32)
    problems.push('WHAT_CHANGED_ENCRYPTION_KEY is not 32 bytes in base64. Make one with: openssl rand -base64 32');

  if (production) problems.push(...(await devmodeProblems(env.ATLAS_DEVMODE_KEYS)));
  problems.push(...(await originProblems(env.WHAT_CHANGED_ORIGINS, opts)));
  problems.push(...handOffProblems(env));
  return problems;
}

/** Signing people in to what changed? (server/sso.ts) needs its origin and its secret together. Neither is
 *  fine: there is then no hand-off. One alone, or a value the server would refuse to use, would leave it
 *  switched off with nothing saying why, so it fails here. Not to be confused with WHAT_CHANGED_ORIGINS above,
 *  which lists the origins a project may link to. */
function handOffProblems(env: Env): string[] {
  const origin = env.WHAT_CHANGED_ORIGIN?.trim();
  const listed = env.WHAT_CHANGED_SECRET?.trim();
  if (!origin && !listed) return [];
  if (!origin)
    return [
      'WHAT_CHANGED_SECRET is set but WHAT_CHANGED_ORIGIN is not. Set both, or neither, or people cannot sign in to what changed? through KRNL OS.',
    ];
  if (!listed)
    return [
      'WHAT_CHANGED_ORIGIN is set but WHAT_CHANGED_SECRET is not. Set both, or neither, or people cannot sign in to what changed? through KRNL OS.',
    ];
  const problems: string[] = [];
  if (!isHttpsOrigin(origin))
    problems.push(
      'WHAT_CHANGED_ORIGIN is not an https origin such as https://changes.krnl.studio (no path, and no slash on the end).',
    );
  else if (!approvedOrigins(env.WHAT_CHANGED_ORIGINS).includes(origin))
    problems.push(
      'WHAT_CHANGED_ORIGIN is not one of the approved what changed? origins. Add it to WHAT_CHANGED_ORIGINS too.',
    );
  const secrets = listed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!secrets.length) problems.push('WHAT_CHANGED_SECRET has no secret in it. Make one with: openssl rand -hex 32');
  secrets.forEach((secret, i) => {
    if (Buffer.byteLength(secret) < 32)
      problems.push(
        `WHAT_CHANGED_SECRET${secrets.length > 1 ? ` (the ${ordinal(i + 1)} one)` : ''} is shorter than 32 bytes, so anyone could guess it and sign in as anybody. Make one with: openssl rand -hex 32`,
      );
  });
  return problems;
}

const ordinal = (n: number) => ['first', 'second', 'third'][n - 1] ?? `number ${n}`;

/** Dev mode signs passes with these keys. Without one, /.well-known/devmode-jwks.json is empty and every
 *  app's dev mode refuses its passes. */
async function devmodeProblems(raw: string | undefined): Promise<string[]> {
  const fix = 'Dev mode cannot sign anyone in. See "The keys" in docs/devmode.md.';
  try {
    const keys = await devmodeKeys(raw);
    if (keys?.jwks.keys.length) return [];
    return [`ATLAS_DEVMODE_KEYS is not set, so the published key set is empty. ${fix}`];
  } catch (error) {
    // Never the value, which is a private key.
    const why =
      error instanceof DevmodeKeysError
        ? error.message
        : 'ATLAS_DEVMODE_KEYS cannot be used (its first key could not be loaded)';
    return [`${why}. ${fix}`];
  }
}

/** The built-in what changed? origin and any added in WHAT_CHANGED_ORIGINS must all answer. */
async function originProblems(extra: string | undefined, opts: ConfigCheckOptions): Promise<string[]> {
  const problems: string[] = [];
  const origins = approvedOrigins(extra);
  const usable = origins.filter((origin) => {
    if (isHttpsOrigin(origin)) return true;
    problems.push(
      `WHAT_CHANGED_ORIGINS has "${origin}", which is not an https origin such as https://changes.example.com. It will never be approved.`,
    );
    return false;
  });
  const answers = await Promise.all(usable.map((origin) => answered(origin, opts)));
  usable.forEach((origin, i) => {
    if (answers[i])
      problems.push(`The what changed? service at ${origin} ${answers[i]}, so linking and releases would fail.`);
  });
  return problems;
}

/** Null when the origin's home page answers, else what went wrong in a few words. */
async function answered(origin: string, opts: ConfigCheckOptions): Promise<string | null> {
  const ms = opts.originTimeoutMs ?? ORIGIN_CHECK_MS;
  try {
    // A redirect is an answer: no one follows it.
    const res = await (opts.fetch ?? fetch)(`${origin}/`, { redirect: 'manual', signal: AbortSignal.timeout(ms) });
    await res.body?.cancel();
    return res.status >= 200 && res.status < 400 ? null : `answered ${res.status}`;
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError'
      ? `did not answer within ${ms / 1000} seconds`
      : 'could not be reached';
  }
}

function isHttpsAddress(value: string) {
  try {
    return new URL(value.trim()).protocol === 'https:';
  } catch {
    return false;
  }
}
