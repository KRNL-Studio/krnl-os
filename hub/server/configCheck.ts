// Is production configured? One check, used twice: by `npm run deploy` before anything is deployed
// (scripts/check-config.ts, on the variables in the deploying shell), and by a running server at
// /api/health?deep=1 (on its own variables). Missing or stale config should stop a deploy, not
// reach people as an error on a page.
//
// Every problem is one plain sentence that names the variable and what to do. A value is never
// printed: several of these are secrets.
import { DevmodeKeysError, devmodeKeys } from '../convex/lib/devmodePass';
import {
  DEFAULT_WHAT_CHANGED_ORIGIN,
  approvedOrigins as whatChangedOrigins,
  isHttpsOrigin,
} from '../convex/lib/whatChanged';
import { DEFAULT_WHATS_TRUE_ORIGIN, approvedOrigins as whatsTrueOrigins } from '../convex/lib/whatsTrue';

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

/** The apps KRNL OS works with: their variables, named in full so tests/self-hosting-doc.test.ts finds them, and
 *  what each is for in the words below. */
const APPS = [
  {
    key: 'WHAT_CHANGED_ENCRYPTION_KEY',
    originName: 'WHAT_CHANGED_ORIGIN',
    secretName: 'WHAT_CHANGED_SECRET',
    originsName: 'WHAT_CHANGED_ORIGINS',
    name: 'what changed?',
    origin: DEFAULT_WHAT_CHANGED_ORIGIN,
    another: 'https://changes.example.com',
    approved: whatChangedOrigins,
    linking: 'linking and releases',
    signIn: 'people cannot sign in to what changed? through KRNL OS',
  },
  {
    key: 'WHATS_TRUE_ENCRYPTION_KEY',
    originName: 'WHATS_TRUE_ORIGIN',
    secretName: 'WHATS_TRUE_SECRET',
    originsName: 'WHATS_TRUE_ORIGINS',
    name: "what's true?",
    origin: DEFAULT_WHATS_TRUE_ORIGIN,
    another: 'https://true.example.com',
    approved: whatsTrueOrigins,
    linking: 'linking docs',
    signIn: "people cannot sign in to what's true? through KRNL OS, and Enable docs is off",
  },
] as const;
type App = (typeof APPS)[number];

/** what's true? is optional: nothing about it is asked for until a deployment sets one of these. */
const WHATS_TRUE_VARIABLES = [
  'WHATS_TRUE_ORIGIN',
  'WHATS_TRUE_SECRET',
  'WHATS_TRUE_ORIGINS',
  'WHATS_TRUE_ENCRYPTION_KEY',
];

const ORIGIN_CHECK_MS = 5000;

export type ConfigCheckOptions = {
  /** For tests. */
  fetch?: typeof fetch;
  /** How long a what changed? or what's true? origin has to answer. */
  originTimeoutMs?: number;
};

/** What is wrong with this configuration. Empty when it is ready. */
export async function checkConfig(env: Env, opts: ConfigCheckOptions = {}): Promise<string[]> {
  const problems: string[] = [];
  const production = env.VERCEL_ENV !== 'preview' && env.VERCEL_ENV !== 'development';
  const has = (name: string) => !!env[name]?.trim();

  for (const [name, purpose] of production ? [...REQUIRED, ...REQUIRED_IN_PRODUCTION] : REQUIRED)
    if (!has(name)) problems.push(`${name} is not set. It is for ${purpose}.`);
  const whatsTrue = WHATS_TRUE_VARIABLES.some(has);
  if (production && whatsTrue && !has('WHATS_TRUE_ENCRYPTION_KEY'))
    problems.push(
      "WHATS_TRUE_ENCRYPTION_KEY is not set. It is for keeping what's true? tokens safe, so a project can link its docs.",
    );

  if (has('ATLAS_DATABASE_URL') && !/^postgres(ql)?:\/\//.test(env.ATLAS_DATABASE_URL!.trim()))
    problems.push('ATLAS_DATABASE_URL is not a Postgres address (it should start with postgresql://).');
  if (has('ATLAS_PUBLIC_URL') && !isHttpsAddress(env.ATLAS_PUBLIC_URL!))
    problems.push('ATLAS_PUBLIC_URL must be an https address, such as https://os.krnl.studio.');
  for (const { key } of APPS) {
    if (has(key) && Buffer.from(env[key]!, 'base64').length !== 32)
      problems.push(`${key} is not 32 bytes in base64. Make one with: openssl rand -base64 32`);
  }

  if (production) problems.push(...(await devmodeProblems(env.ATLAS_DEVMODE_KEYS)));
  for (const app of APPS) {
    // Until a deployment uses what's true?, its built-in service is not asked: it may not be up yet.
    if (app.originName === 'WHATS_TRUE_ORIGIN' && !whatsTrue) continue;
    problems.push(...(await originProblems(app, env[app.originsName], opts)));
  }
  for (const app of APPS) problems.push(...handOffProblems(app, env));
  if (sharedSecret(env)) problems.push(SHARED_SECRET);
  return problems;
}

const secretsIn = (listed: string | undefined) =>
  (listed ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Signing people in to an app (server/sso.ts) needs its origin and its secret together. Neither is fine:
 *  there is then no hand-off. One alone, or a value the server would refuse to use, would leave it switched
 *  off with nothing saying why, so it fails here. Not to be confused with WHAT_CHANGED_ORIGINS and
 *  WHATS_TRUE_ORIGINS below, which list the origins a project may link to. */
function handOffProblems(app: App, env: Env): string[] {
  const { originName, secretName } = app;
  const origin = env[originName]?.trim();
  const listed = env[secretName]?.trim();
  if (!origin && !listed) return [];
  if (!origin) return [`${secretName} is set but ${originName} is not. Set both, or neither, or ${app.signIn}.`];
  if (!listed) return [`${originName} is set but ${secretName} is not. Set both, or neither, or ${app.signIn}.`];
  const problems: string[] = [];
  if (!isHttpsOrigin(origin))
    problems.push(`${originName} is not an https origin such as ${app.origin} (no path, and no slash on the end).`);
  else if (!app.approved(env[app.originsName]).includes(origin))
    problems.push(`${originName} is not one of the approved ${app.name} origins. Add it to ${app.originsName} too.`);
  const secrets = secretsIn(listed);
  if (!secrets.length) problems.push(`${secretName} has no secret in it. Make one with: openssl rand -hex 32`);
  secrets.forEach((secret, i) => {
    if (Buffer.byteLength(secret) < 32)
      problems.push(
        `${secretName}${secrets.length > 1 ? ` (the ${ordinal(i + 1)} one)` : ''} is shorter than 32 bytes, so anyone could guess it and sign in as anybody. Make one with: openssl rand -hex 32`,
      );
  });
  return problems;
}

/** Each app's secret signs the ID tokens it accepts. An app that held the other's secret could sign anyone in
 *  to it. */
const SHARED_SECRET =
  'WHATS_TRUE_SECRET has a secret that is in WHAT_CHANGED_SECRET too. Each app needs its own, or either could sign people in to the other. Make one with: openssl rand -hex 32';
function sharedSecret(env: Env) {
  const changed = new Set(secretsIn(env.WHAT_CHANGED_SECRET));
  return secretsIn(env.WHATS_TRUE_SECRET).some((secret) => changed.has(secret));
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

/** The app's built-in origin and any added in its _ORIGINS variable must all answer. */
async function originProblems(app: App, extra: string | undefined, opts: ConfigCheckOptions): Promise<string[]> {
  const problems: string[] = [];
  const origins = app.approved(extra);
  const usable = origins.filter((origin) => {
    if (isHttpsOrigin(origin)) return true;
    problems.push(
      `${app.originsName} has "${origin}", which is not an https origin such as ${app.another}. It will never be approved.`,
    );
    return false;
  });
  const answers = await Promise.all(usable.map((origin) => answered(origin, opts)));
  usable.forEach((origin, i) => {
    if (answers[i]) problems.push(`The ${app.name} service at ${origin} ${answers[i]}, so ${app.linking} would fail.`);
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
