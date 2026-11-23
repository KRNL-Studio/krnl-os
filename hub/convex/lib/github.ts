import { createHmac, createPrivateKey, sign, timingSafeEqual } from 'node:crypto';
import { KEY_MAX } from './projectKeys';

/* Talking to GitHub as the Atlas GitHub App (docs/github.md). Nothing here keeps a token. */

export const GITHUB_API = 'https://api.github.com';

export type GitHubConfig = {
  appId: string;
  slug: string;
  privateKey: string;
  webhookSecret: string;
  clientId: string;
  clientSecret: string;
};

/** The App's settings, or null until all of them are set (then GitHub shows as not configured). */
export function githubConfig(): GitHubConfig | null {
  const c = {
    appId: process.env.GITHUB_APP_ID ?? '',
    slug: process.env.GITHUB_APP_SLUG ?? '',
    // Vercel and .env files often keep a PEM on one line with literal \n.
    privateKey: (process.env.GITHUB_APP_PRIVATE_KEY ?? '').replace(/\\n/g, '\n'),
    webhookSecret: process.env.GITHUB_WEBHOOK_SECRET ?? '',
    clientId: process.env.GITHUB_APP_CLIENT_ID ?? '',
    clientSecret: process.env.GITHUB_APP_CLIENT_SECRET ?? '',
  };
  return Object.values(c).every(Boolean) ? c : null;
}

const hmac = (secret: string, data: string) => createHmac('sha256', secret).update(data).digest();

/** Whether `header` (X-Hub-Signature-256) is GitHub's signature of exactly this body. */
export function verifySignature(secret: string, body: string, header: string | null) {
  const m = /^sha256=([0-9a-f]{64})$/.exec(header ?? '');
  if (!m) return false;
  const want = hmac(secret, body);
  const got = Buffer.from(m[1], 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export type State = { w: string; m: string; p: string; exp: number; nonce?: string };

const stateKey = (secret: string) => hmac(secret, 'atlas-github-state').toString('hex');

/** A short-lived, signed note of who started connecting, carried through GitHub's install page. */
export function signState(secret: string, s: State) {
  const body = Buffer.from(JSON.stringify(s)).toString('base64url');
  return `${body}.${hmac(stateKey(secret), body).toString('base64url')}`;
}

export function readState(secret: string, raw: string | null, now = Date.now()): State | null {
  const [body, mac] = (raw ?? '').split('.');
  if (!body || !mac) return null;
  const want = hmac(stateKey(secret), body);
  const got = Buffer.from(mac, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as State;
    return typeof s.exp === 'number' && s.exp > now && s.w && s.m && s.p ? s : null;
  } catch {
    return null;
  }
}

export const GITHUB_SETUP_COOKIE = 'krnl_github_setup';
export const GITHUB_SESSION_COOKIE = 'krnl_github_session';
export type SetupSession = { user: string; sid: string };
const sessionValue = (session: SetupSession) => Buffer.from(JSON.stringify([session.user, session.sid])).toString('base64url');
const browserProof = (secret: string, state: string, session: SetupSession) =>
  hmac(secret, `krnl-github-browser:${sessionValue(session)}:${state}`);

export function githubSessionCookie(session: SetupSession | null, maxAge: number) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  const body = session && secret ? sessionValue(session) : '';
  const value = body && secret ? `${body}.${hmac(secret, `krnl-github-session:${body}`).toString('hex')}` : '';
  return `${GITHUB_SESSION_COOKIE}=${value}; Path=/api/github/setup; Max-Age=${value ? maxAge : 0}; HttpOnly; SameSite=Lax; Secure`;
}

export function readGithubSession(secret: string, value: string | null): SetupSession | null {
  const [body, proof, extra] = (value ?? '').split('.');
  if (!body || extra !== undefined || !proof || !/^[0-9a-f]{64}$/.test(proof) ||
    !timingSafeEqual(hmac(secret, `krnl-github-session:${body}`), Buffer.from(proof, 'hex'))) return null;
  try {
    const [user, sid] = JSON.parse(Buffer.from(body, 'base64url').toString());
    return typeof user === 'string' && user && typeof sid === 'string' && sid ? { user, sid } : null;
  } catch {
    return null;
  }
}

/** Issued only for a successful, authenticated connectUrl RPC. The URL never carries the proof. */
export function githubSetupCookie(url: string, session: SetupSession, secure: boolean) {
  const secret = githubConfig()?.webhookSecret;
  const raw = new URL(url).searchParams.get('state');
  if (!secret || !raw || !readState(secret, raw)?.nonce) return null;
  return `${GITHUB_SETUP_COOKIE}=${browserProof(secret, raw, session).toString('hex')}; Path=/api/github/setup; Max-Age=3600; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function verifySetupCookie(secret: string, raw: string, session: SetupSession, cookie: string | null) {
  if (!cookie || !/^[0-9a-f]{64}$/.test(cookie)) return false;
  return timingSafeEqual(browserProof(secret, raw, session), Buffer.from(cookie, 'hex'));
}

const KEY_RE = new RegExp(`(?<![A-Za-z0-9])([A-Za-z0-9]{1,${KEY_MAX}})-(\\d{1,7})(?![0-9])`, 'g');
const KEYS_MAX = 20;

/** Issue keys named in branch names, titles, bodies or commit messages: `ATL-12`, or `atl-12` in a branch. */
export function issueKeys(...texts: (string | null | undefined)[]) {
  const out = new Map<string, { key: string; number: number }>();
  for (const text of texts) {
    for (const m of (text ?? '').slice(0, 20_000).matchAll(KEY_RE)) {
      const key = m[1].toUpperCase();
      const number = Number(m[2]);
      if (number > 0) out.set(`${key}-${number}`, { key, number });
      if (out.size >= KEYS_MAX) return [...out.values()];
    }
  }
  return [...out.values()];
}

const KEY = `(?<![A-Za-z0-9])[A-Za-z0-9]{1,${KEY_MAX}}-\\d{1,7}(?![0-9])`;
// Keys at the start of a title, before any other word: "LAU-3: …", "LAU-3 LAU-4 …", "[LAU-3] …", "LAU-3 and LAU-4 …".
const LEADING = new RegExp(`^[\\s[(]*(${KEY})[\\])]*(?:\\s*(?:,|&|\\+|/|\\band\\b))?`, 'i');
const CLOSING = new RegExp(`\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b:?\\s+(${KEY})`, 'gi');
const PARTIAL = new RegExp(`\\b(?:part\\s+of|refs?)\\b:?\\s+(${KEY})`, 'gi');
// "atl-07" names the same issue as "ATL-7", as in issueKeys.
const normal = (key: string) => {
  const [project, number] = key.split('-');
  return `${project.toUpperCase()}-${Number(number)}`;
};

/**
 * The keys a pull request says it finishes (KOB-70): in its branch name, at the start of its title, or
 * after "closes", "fixes" or "resolves" in its title or body. "Part of LAU-3" or "Refs LAU-3" anywhere
 * says it does not, even with the key in the branch. Any other mention only links the issue.
 */
export function finishedKeys(branch: string | undefined, title: string | undefined, body: string | undefined) {
  const { finishes, partOf } = pullKeys(branch, title, body);
  return new Set([...finishes].filter((k) => !partOf.has(k)));
}

/** The keys a pull request says it finishes, and those it says it is only part of, before one rules out the other.
 *  Two keys can name one issue once it has moved (KOB-52), so github.ts compares the issues they find. */
export function pullKeys(branch: string | undefined, title: string | undefined, body: string | undefined) {
  const finishes = new Set(issueKeys(branch).map((k) => `${k.key}-${k.number}`));
  let rest = title ?? '';
  for (let m = LEADING.exec(rest); m; m = LEADING.exec(rest)) {
    finishes.add(normal(m[1]));
    rest = rest.slice(m[0].length);
  }
  const said = [title, body].map((text) => (text ?? '').slice(0, 20_000)).join('\n');
  for (const m of said.matchAll(CLOSING)) finishes.add(normal(m[1]));
  const partOf = new Set([...said.matchAll(PARTIAL)].map((m) => normal(m[1])));
  return { finishes, partOf };
}

/**
 * Whether an issue's description has a "Done when" list (a line starting "Done when", as text, bold or a
 * heading). Merging a pull request does not prove such a list is met, so it sends the issue to In review
 * (KOB-71).
 */
export function hasDoneWhen(description: string | undefined) {
  return /^[ \t>]*(?:#{1,6}[ \t]+|[*_]{1,2})?done when(?![A-Za-z0-9])/im.test(description ?? '');
}

/** The App's own JWT (RS256, ten minutes at most), for asking GitHub for installation tokens. */
export function appJwt(c: Pick<GitHubConfig, 'appId' | 'privateKey'>, now = Date.now()) {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor(now / 1000) - 60; // GitHub's clock may be behind
  const head = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat, exp: iat + 540, iss: c.appId })}`;
  const sig = sign('sha256', Buffer.from(head), createPrivateKey(c.privateKey)).toString('base64url');
  return `${head}.${sig}`;
}

export class GitHubError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export const GITHUB_INTERRUPTED = 'The GitHub connection was interrupted. Reconnect to try again.';

/** GitHub may have issued a credential that KRNL OS did not receive. */
export class GitHubExchangeInterrupted extends Error {
  constructor() { super(GITHUB_INTERRUPTED); }
}

/** One call to GitHub's REST API. */
export async function gh<T>(path: string, auth: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path.startsWith('https://') ? path : `${GITHUB_API}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'accept': 'application/vnd.github+json',
      'authorization': auth,
      'user-agent': 'KRNL-OS',
      'x-github-api-version': '2022-11-28',
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new GitHubError(
      res.status,
      `GitHub said ${res.status} to ${path.split('?')[0]}${detail ? `: ${detail.slice(0, 200)}` : ''}`,
    );
  }
  return (await res.json()) as T;
}

/** A ten-minute token to act as one installation. Asked for each time, never kept. */
export async function installationToken(c: GitHubConfig, installationId: number) {
  const auth = `Bearer ${appJwt(c)}`;
  try {
    const r = await gh<{ token: string }>(`/app/installations/${installationId}/access_tokens`, auth, { method: 'POST' });
    if (!r || typeof r.token !== 'string' || !r.token) throw new GitHubExchangeInterrupted();
    return `Bearer ${r.token}`;
  } catch (e) {
    if (e instanceof GitHubError && e.status < 500) throw e;
    throw new GitHubExchangeInterrupted();
  }
}

/** Trades the code GitHub gives back after installing for a token that speaks as that person. */
export async function userToken(c: GitHubConfig, code: string) {
  let res: Response;
  try {
    res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'accept': 'application/json', 'content-type': 'application/json', 'user-agent': 'KRNL-OS' },
      body: JSON.stringify({ client_id: c.clientId, client_secret: c.clientSecret, code }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new GitHubExchangeInterrupted();
  }
  if (res.status >= 500) throw new GitHubExchangeInterrupted();
  const refusal = () => new GitHubError(res.status, 'GitHub did not accept the sign-in code');
  if (!res.ok) throw refusal();
  const result = await res.json().catch(() => null) as { access_token?: unknown; error?: unknown } | null;
  if (result && typeof result.error === 'string') throw refusal();
  if (!result || typeof result.access_token !== 'string' || !result.access_token) throw new GitHubExchangeInterrupted();
  return `Bearer ${result.access_token}`;
}

export type GitHubRepo = {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  html_url?: string;
};

/* Webhook payloads are large. `digest` keeps only what Atlas uses, so the mutation that handles
   a delivery gets a small, known shape. Events KRNL OS does not use come back null. */

export type RepoRef = { id: number; fullName: string; defaultBranch?: string; private?: boolean };
export type Checks = 'pending' | 'success' | 'failure';

export type Digest =
  | {
      kind: 'pull';
      installationId: number;
      repo: RepoRef;
      action: string;
      number: number;
      title: string;
      body: string;
      url: string;
      author?: string;
      branch: string;
      headSha: string;
      state: 'open' | 'draft' | 'closed' | 'merged';
      mergedAt?: number;
      /** The commit the merge left on the base branch: the squash, the merge commit, or the last rebased commit. */
      mergeSha?: string;
      at: number;
    }
  | {
      kind: 'push';
      installationId: number;
      repo: RepoRef;
      branch?: string;
      after?: string;
      commits: { sha: string; message: string; url: string; author?: string; at: number }[];
      /** Commits the push had beyond the ones kept here. */
      dropped?: number;
      /** GitHub sent as many commits as it ever puts in one push, so there may have been more that it never counted. */
      capped?: boolean;
    }
  | {
      kind: 'release';
      installationId: number;
      repo: RepoRef;
      action: 'published' | 'edited' | 'deleted';
      id: number;
      previous: [string | null, string | null];
      tag: string;
      name: string;
      notes: string;
      url: string;
      author?: string;
      prerelease: boolean;
      publishedAt: number;
    }
  | { kind: 'checks'; installationId: number; repo: RepoRef; headSha: string; checks: Checks; pulls: number[] }
  | { kind: 'installation'; installationId: number; action: 'deleted' | 'suspend' | 'unsuspend' }
  | { kind: 'repos'; installationId: number; removed: number[] };

/** The most commits GitHub puts in one push delivery. */
const GITHUB_PUSH_MAX = 2048;

type Any = Record<string, any>; // a webhook payload, checked field by field below
const str = (x: unknown, max = 500) => (typeof x === 'string' ? x.slice(0, max) : '');
const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
const time = (x: unknown) => {
  const t = typeof x === 'string' ? Date.parse(x) : NaN;
  return Number.isFinite(t) ? t : Date.now();
};
const login = (u: unknown) => str((u as Any | null)?.login, 100) || undefined;

function repoOf(r: Any | undefined): RepoRef | null {
  if (!r || !num(r.id) || !str(r.full_name)) return null;
  return {
    id: num(r.id),
    fullName: str(r.full_name, 200),
    ...(typeof r.default_branch === 'string' ? { defaultBranch: str(r.default_branch, 200) } : {}),
    ...(typeof r.private === 'boolean' ? { private: r.private } : {}),
  };
}

const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);

export function digest(event: string, p: Any): Digest | null {
  const installationId = num(p?.installation?.id);
  if (!installationId) return null;
  if (event === 'installation') {
    return ['deleted', 'suspend', 'unsuspend'].includes(p.action)
      ? { kind: 'installation', installationId, action: p.action }
      : null;
  }
  if (event === 'installation_repositories') {
    const removed = (Array.isArray(p.repositories_removed) ? p.repositories_removed : [])
      .map((r: Any) => num(r?.id))
      .filter(Boolean);
    return removed.length ? { kind: 'repos', installationId, removed: removed.slice(0, 500) } : null;
  }
  const repo = repoOf(p.repository);
  if (!repo) return null;
  if (event === 'pull_request') {
    const pr = p.pull_request as Any | undefined;
    if (!pr || !num(pr.number)) return null;
    const merged = pr.merged === true;
    return {
      kind: 'pull',
      installationId,
      repo,
      action: str(p.action, 40),
      number: num(pr.number),
      title: str(pr.title, 300),
      body: str(pr.body, 20_000),
      url: str(pr.html_url),
      author: login(pr.user),
      branch: str(pr.head?.ref, 250),
      headSha: str(pr.head?.sha, 64),
      state: merged ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'draft' : 'open',
      ...(merged ? { mergedAt: time(pr.merged_at) } : {}),
      ...(merged && str(pr.merge_commit_sha, 64) ? { mergeSha: str(pr.merge_commit_sha, 64) } : {}),
      at: time(pr.updated_at),
    };
  }
  if (event === 'push') {
    const ref = str(p.ref, 300);
    if (!ref.startsWith('refs/heads/')) return null; // tags are releases' business
    const commits = (Array.isArray(p.commits) ? p.commits : []).slice(0, 100).map((c: Any) => ({
      sha: str(c?.id, 64),
      message: str(c?.message, 5_000),
      url: str(c?.url),
      author: str(c?.author?.username, 100) || str(c?.author?.name, 100) || undefined,
      at: time(c?.timestamp),
    }));
    const all = Array.isArray(p.commits) ? p.commits.length : 0;
    const after = str(p.after, 64);
    return {
      kind: 'push',
      installationId,
      repo,
      branch: ref.slice('refs/heads/'.length),
      ...(after ? { after } : {}),
      commits: commits.filter((c: { sha: string }) => c.sha),
      ...(all > commits.length ? { dropped: all - commits.length } : {}),
      ...(all >= GITHUB_PUSH_MAX ? { capped: true } : {}),
    };
  }
  if (event === 'release') {
    const r = p.release as Any | undefined;
    if (!r || !num(r.id) || !['published', 'edited', 'deleted'].includes(p.action)) return null;
    if (r.draft) return null;
    const bodyFrom: unknown = p.changes?.body?.from;
    const nameFrom: unknown = p.changes?.name?.from;
    return {
      kind: 'release',
      installationId,
      repo,
      action: p.action,
      id: num(r.id),
      previous: [typeof bodyFrom === 'string' ? str(bodyFrom, 50_000) : null,
        typeof nameFrom === 'string' ? str(nameFrom, 300) : null],
      tag: str(r.tag_name, 200),
      name: str(r.name, 300) || str(r.tag_name, 200),
      notes: str(r.body, 50_000),
      url: str(r.html_url),
      author: login(r.author),
      prerelease: r.prerelease === true,
      publishedAt: time(r.published_at),
    };
  }
  if (event === 'check_suite') {
    const s = p.check_suite as Any | undefined;
    if (!s || !str(s.head_sha)) return null;
    const c = s.conclusion as string | null;
    if (c === 'stale') return null;
    const checks: Checks = s.status !== 'completed' || !c ? 'pending' : FAILED.has(c) ? 'failure' : 'success';
    const pulls = (Array.isArray(s.pull_requests) ? s.pull_requests : [])
      .map((x: Any) => num(x?.number))
      .filter(Boolean);
    return { kind: 'checks', installationId, repo, headSha: str(s.head_sha, 64), checks, pulls: pulls.slice(0, 50) };
  }
  return null;
}
