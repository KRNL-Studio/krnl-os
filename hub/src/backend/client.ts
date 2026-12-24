// The browser's connection to Atlas's backend, with the interface of Convex's
// ConvexReactClient so the app (and libraries written for Convex) run unchanged.
//
// Calls go to /api/rpc, batched per tick. A query's answer comes back with the
// Realtime topics and tables it read; the client listens on those topics and re-runs
// the query only when a write lands on one of its tables. A mutation's answer lists
// the topics it wrote, so the writer's own queries refresh without waiting.
//
// One client talks to one home (src/homes): every request goes through that home's transport, and
// `close()` lets go of everything it holds, so a client opened for another home starts from nothing.
import {
  compareKeys,
  cursorKeys,
  encodeCursor,
  rowKeys,
  type ViewRequest,
  type ViewResult,
} from '../../shared/databases';
import type { RealtimeChannel, RealtimeClient, RealtimeClientOptions } from '@supabase/realtime-js';
import { getFunctionName } from 'convex/server';
import { ConvexError, convexToJson, jsonToConvex, type Value } from 'convex/values';
import { absoluteLinks, relativeLinks, resolveHomeLink } from '../homes/links';
import { localTransport, type HomeTransport } from '../homes/transport';
import { ASLEEP, BACKGROUND, onSomebody, somebodyHere } from '../lib/attention';
import { CHANNEL_ERROR, realtimeLibrary, SUBSCRIBED } from './realtime';

type Dep = { topic: string; tables: string[] };
/** How many changes the core had counted, and which run of it counted them (`Changes` in live.rs). */
type At = readonly [core: number, count: number];
type Result =
  | { status: 'success'; value: any; deps?: Dep[]; writes?: Dep[]; at?: At; ms?: number }
  | { status: 'error'; errorMessage: string; errorData?: any; code?: string };
type Kind = 'query' | 'mutation' | 'action';
type TokenFetcher = (args: { forceRefreshToken: boolean }) => Promise<string | null | undefined>;
/** What a refused request answers when the caller is over the per-minute limit: nothing ran. */
type Limit = { results: Result[]; wait: number };

export const nameOf = (ref: any): string => (typeof ref === 'string' ? ref : getFunctionName(ref));
const keyOf = (name: string, args: any) => `${name}|${JSON.stringify(convexToJson((args ?? {}) as Value))}`;

function toError(r: Extract<Result, { status: 'error' }>): Error {
  if (r.code === CLOSED || r.code === CLOSED_UNCERTAIN) return new HomeClosedError(r.code, r.errorMessage);
  if (r.errorData !== undefined) {
    const e = new ConvexError(jsonToConvex(r.errorData) as any);
    return e;
  }
  return new Error(r.errorMessage);
}

/** Whether an answer read at `read` has the change counted at `change`. An older core counts nothing: then no. */
const has = (read: At | null, change: At | undefined) => !!read && !!change && read[0] === change[0] && read[1] >= change[1];
/** The later of two changes, or none when they cannot be compared. */
const later = (a: At | undefined, b: At | undefined) => (a && b && a[0] === b[0] ? (a[1] > b[1] ? a : b) : undefined);

/** Other people's changes ask for an answer again at once, then not until it has rested for this many times what it cost
 *  the core, and this long at most. A cheap answer keeps up with everything. A costly one, in a team where something
 *  changes all the time, would otherwise be worked out without a pause for every window that shows it. */
const REST_TIMES = 20;
const REST_MOST_MS = 10_000;

class Entry {
  value: any = undefined;
  /** The server's answer as it came, so an identical refetch keeps `value` and re-renders nothing. */
  raw: string | null = null;
  error: Error | null = null;
  loaded = false;
  stale = true;
  deps: Dep[] = [];
  /** What the answer shown has in it. */
  at: At | null = null;
  listeners = new Set<() => void>();
  watchers = 0;
  inflight: Promise<void> | null = null;
  again = false;
  /** The change it is asked again for. An answer already on its way may turn out to have it. */
  since: At | undefined = undefined;
  /** Whether the answer on its way is wanted again now, not only because of what somebody else changed. */
  hurry = false;
  /** Until when a change of somebody else's waits. */
  rest = 0;
  restTimer: ReturnType<typeof setTimeout> | null = null;
  failures = 0;
  readAt = 0;
  eviction: ReturnType<typeof setTimeout> | null = null;
  retryTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    readonly key: string,
    readonly name: string,
    readonly args: any,
  ) {}
}

type Overlay = {
  values: Map<string, any>;
  apply: (store: LocalStore) => void | ((value: any) => void);
};

type Pending = { kind: Kind; name: string; args: any; resolve: (r: Result) => void };
/** `opId` names one write, so the server can tell a resend from a new change. */
type Call = { kind: Kind; name: string; args: any; opId?: string; keepalive?: boolean };

/** How long an answer nobody shows is kept, so that going back to a page waits for nothing, and how many are. A
 *  change still marks one that is kept, and it is read again when it is next shown. */
const KEEP_MS = 30 * 60_000;
const KEEP_MOST = 200;
/** A file's link is good for this long (DOWNLOAD_TTL_MS in krnl-api storage.rs), and so is an answer that has one. */
const LINK_MS = 5 * 60_000;
/** Longer than a function may run (a minute), so only a request that has stopped answering is cut off. */
const REQUEST_TIMEOUT_MS = 90_000;
/** Marks a request that failed in transit, as opposed to an answer from the server. */
const NETWORK = 'network';
/** The answer for each call when the caller is over the per-minute limit (server/rpcLimit.ts): nothing ran. */
const RATE_LIMITED = 'rate_limited';
/** The server's own words for it (server/handler.ts, krnl-api rpc_limit.rs), for a call held back here. */
const RATE_LIMITED_MESSAGE = 'Too many requests. Wait a moment and try again.';
/** Every call is unauthenticated: the server refused the sign-in itself, before running anything. */
const UNAUTHENTICATED = 'unauthenticated';
/** A trial in KRNL Cloud sleeps, and this was a timer's request, which does not wake it. */
export const RESTING = 'resting';
/** KRNL Cloud holds a request for some seconds while a workspace wakes. If that is not enough it says so, and the
 *  request is made again after a pause, this many times. */
const WAKE_TRIES = 8;
const WAKE_PAUSE_MS = 2_000;
const NOT_AWAKE = 'Your workspace is still waking up, so this was not sent. Try again in a moment.';
/** Reading and typing send nothing. While somebody does either, one query this often says so. */
const HERE_MS = 4 * 60_000;
/** How long to wait when a refusal for too many requests names no wait, and the longest wait believed. Both
 *  backends count a minute at a time and say how much of it is left (`Retry-After`). */
const LIMIT_WAIT_S = 60;
const LIMIT_MAX_S = 600;
/** The pages and tabs of one account are refused together and would all come back at the same instant, the
 *  first of the next minute. Each waits a little longer, by chance: up to a quarter of the wait, at most 3 s. */
const LIMIT_SPREAD = 0.25;
const LIMIT_SPREAD_MAX_MS = 3_000;
const UNCERTAIN =
  'The connection dropped before the server confirmed this change, so it may or may not have been saved. Check before trying again.';
/** A resent write refused because the sign-in ran out: the first attempt may still have been saved. */
const SIGNED_OUT_UNCERTAIN =
  'You were signed out before the server confirmed this change, so it may or may not have been saved. Sign in again and check before trying again.';
/** A pass fetched or asked for this recently is not asked for again when a join is refused: the refusal came before
 *  it. While joins go on being refused, the wait doubles up to the last: the refusal is then about the topic (access
 *  taken away), and a new pass will not change it. */
const PASS_RETRY_MS = 5_000;
const PASS_RETRY_MAX_MS = 300_000;
/** While the home is not answering, how long to wait between tries: doubling from the first to the last. */
const PROBE_FIRST_MS = 2_000;
const PROBE_MAX_MS = 10_000;
/** A query with no answer for this long may mean its home is not answering, though the request has not failed yet: a
 *  server behind a network that drops packets never refuses, and each try waits for the whole timeout. A probe then
 *  asks (probeHome), since a query can also be slow on a server that is there. */
const HANG_MS = 15_000;
/** How long a probe waits for its answer. It asks for a small public answer that no limit counts. */
export const PROBE_TIMEOUT_MS = 5_000;

/** The answer for a call made to, or still waiting in, a client that was closed: it was never sent. */
export const CLOSED = 'closed';
/** The answer for a write that was on its way when its client closed: it may or may not have been saved. */
export const CLOSED_UNCERTAIN = 'closed-uncertain';
const CLOSED_UNSENT_MESSAGE = 'This home was closed before this was sent.';
const CLOSED_UNCERTAIN_MESSAGE =
  'This home was closed before the server answered, so this change may or may not have been saved. Open the home again and check.';
const unsent = (): Result => ({ status: 'error', errorMessage: CLOSED_UNSENT_MESSAGE, code: CLOSED });
const heldBack = (): Result => ({ status: 'error', errorMessage: RATE_LIMITED_MESSAGE, code: RATE_LIMITED });

/** The seconds a `Retry-After` header asks for: a number of seconds or an HTTP date. Null when it says neither. */
export function retryAfterSeconds(header: string | null, now: number): number | null {
  const text = header?.trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

/** The error a call to a closed client rejects with: `code` says whether it was sent. */
export class HomeClosedError extends Error {
  constructor(
    readonly code: typeof CLOSED | typeof CLOSED_UNCERTAIN,
    message = code === CLOSED ? CLOSED_UNSENT_MESSAGE : CLOSED_UNCERTAIN_MESSAGE,
  ) {
    super(message);
    this.name = 'HomeClosedError';
  }
}

/** A signal that aborts when any of `signals` does. */
export function eitherSignal(...signals: (AbortSignal | null | undefined)[]): AbortSignal {
  const given = signals.filter((s): s is AbortSignal => !!s);
  if (given.length === 1) return given[0];
  const out = new AbortController();
  for (const s of given) {
    if (s.aborted) {
      out.abort(s.reason);
      break;
    }
    s.addEventListener('abort', () => out.abort(s.reason), { once: true, signal: out.signal });
  }
  return out.signal;
}

export type ClientOptions = { realtimeUrl?: string; realtimeKey?: string; apiBase?: string; transport?: HomeTransport };

export class ConvexReactClient {
  private entries = new Map<string, Entry>();
  /** The entries nobody shows, the first let go of first. */
  private idle = new Set<Entry>();
  private overlays: Overlay[] = [];
  private queue: Pending[] = [];
  private flushing = false;
  private fetchToken: TokenFetcher | null = null;
  private onAuthChange: ((isAuthenticated: boolean) => void) | null = null;
  /** Called when the server refuses a sign-in even with a token fetched afresh: the session has ended. */
  private onAuthRefused: (() => void) | null = null;
  private databasePatches: Promise<void> = Promise.resolve();
  /** `at`: when anything in it may have changed, said as it was joined. `tables`: when each table last did, heard since. */
  private topics = new Map<string, { channel?: RealtimeChannel; count: number; at?: At; tables: Map<string, At> }>();
  private mutations: Promise<unknown> = Promise.resolve();
  /** Whether the server's latest answer said it keeps write receipts: only then is a lost write sent
   *  again, so a rollback to a server without them stops the resends. */
  private receipts = false;
  private hiddenAt = 0;
  /** Whether nobody can see this window. It then asks for nothing that changes, and counts as long hidden, so it asks once
   *  for everything it shows when it is seen, however much that was. */
  private unseen() {
    if (!globalThis.document?.hidden) return false;
    this.hiddenAt = 1;
    return true;
  }
  private closed = false;
  /** False once a query has given up because its home did not answer, until the home answers again. */
  private answering = true;
  private readonly answeringListeners = new Set<() => void>();
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probeDelay = PROBE_FIRST_MS;
  private probing: Promise<boolean> | null = null;
  /** Only queries that waited through a failed probe can be restarted on recovery. */
  private stuck = new Set<AbortController>();
  /** Queries that passed the hang time while the home was already marked down. One is stuck only once a probe
   *  fails while it waits: sent as the home came back, it may just be slow. */
  private waiting = new Set<AbortController>();
  /** While the server refuses this caller for too many requests: when the client asks again (ms since the epoch),
   *  or 0. Nothing is sent before then, since every call sent is counted, refused or not. */
  private limitedUntil = 0;
  /** An answer during a probe takes precedence over its timeout. */
  private answers = 0;
  private limitTimer: ReturnType<typeof setTimeout> | null = null;
  /** A timer's request was told that the workspace sleeps. The page rests with it until somebody is back. */
  private resting = false;
  /** When this client last sent what a person's request looks like. */
  private countedAt = Date.now();
  /** Aborted by `close()`: every request this client has on its way stops with it. */
  private readonly lifetime = new AbortController();
  private readonly closers = new Set<() => void>();
  /** The live connection, once `live` has made it. */
  private realtime: RealtimeClient | null = null;
  /** What it is made with, or null for a home that has none. */
  private readonly address: { url: string; options: RealtimeClientOptions } | null;
  private connecting: Promise<RealtimeClient | null> | null = null;
  /** How this client reaches its home: the page's own origin unless a remote home's transport is given. */
  readonly transport: HomeTransport;
  private readonly onVisibility = () => {
    if (document.hidden) this.hiddenAt = Date.now();
    else if (this.hiddenAt && Date.now() - this.hiddenAt > 30_000) this.refreshAll();
  };
  private readonly onOnline = () => this.refreshAll();

  constructor(address?: string, opts: ClientOptions = {}) {
    this.transport = opts.transport ?? localTransport(opts.apiBase ?? address ?? '');
    const target = this.transport.realtime();
    const url = target?.url ?? opts.realtimeUrl ?? import.meta.env.VITE_SUPABASE_URL;
    const key = target?.key ?? opts.realtimeKey ?? import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
    // Channels are private: Realtime lets this client listen only on topics its pass covers
    // (/api/realtime-token). The client asks for the pass on connect and every heartbeat;
    // passPromise answers from the one it holds until shortly before it expires.
    this.address =
      url && key
        ? {
            url: `${String(url).replace(/^http/, 'ws')}/realtime/v1`,
            options: {
              params: { apikey: key },
              accessToken: () => this.realtimePass(),
              ...(target?.transport ? { transport: target.transport } : {}),
            },
          }
        : null;
    if (typeof document !== 'undefined') {
      // A tab that slept may have missed changes: refresh what it shows when it wakes.
      document.addEventListener('visibilitychange', this.onVisibility);
      window.addEventListener('online', this.onOnline);
      this.onClose(onSomebody(() => this.somebody()));
    }
  }

  /** Which home this client talks to. */
  get homeId(): string {
    return this.transport.homeId;
  }

  /** Aborts when this client closes, so work for its home (an upload, a download) stops with it. */
  get signal(): AbortSignal {
    return this.lifetime.signal;
  }

  /** Run `fn` when this client closes (at once if it has). Returns a function that cancels it. */
  onClose(fn: () => void): () => void {
    if (this.closed) {
      fn();
      return () => {};
    }
    this.closers.add(fn);
    return () => this.closers.delete(fn);
  }

  /** A request to this client's home, for what is not an RPC (file uploads and downloads). It is aborted
   *  when the client closes. */
  fetch(path: string, init?: RequestInit): Promise<Response> {
    if (this.closed) return Promise.reject(new HomeClosedError(CLOSED));
    return this.transport.fetch(path, { ...init, signal: eitherSignal(init?.signal, this.lifetime.signal) });
  }

  /** A link from this home's answers as one the page can load (`/api/storage/...` on a remote home). */
  resolveUrl(link: string): string {
    return resolveHomeLink(link, this.transport.remote ? this.transport.origin : '');
  }

  /** A value from the server: a remote home's relative file links made absolute. */
  private decode(json: any): any {
    const value = jsonToConvex(json);
    return this.transport.remote ? absoluteLinks(value, this.transport.origin) : value;
  }

  /** Arguments for the server: a remote home's file links as it gave them. */
  private encode(args: any): any {
    const value = (args ?? {}) as Value;
    return convexToJson(this.transport.remote ? relativeLinks(value, this.transport.origin) : value);
  }

  /* ------------------------------------------------------------ auth */

  /** `onRefused` runs when the server refuses the sign-in even with a token fetched afresh. Without it, the calls
   *  refused fail with an error, as before. */
  setAuth(fetchToken: TokenFetcher, onChange?: (isAuthenticated: boolean) => void, onRefused?: () => void) {
    if (this.closed) return;
    this.fetchToken = fetchToken;
    this.onAuthRefused = onRefused ?? null;
    this.pass = null;
    // A socket that listens already gets a pass for the new sign-in now. Otherwise the pass waits for the
    // first topic a query names (join). Asking at sign-in went out before users.ensure had made the person's
    // row on a first start, and the server refused it with a 401, as it refuses anyone with no row.
    if (this.topics.size) this.renewAuth(this.realtimePass());
    else this.renewPass = true;
    this.onAuthChange = onChange ?? null;
    this.refreshAll();
    void this.token(false).then((t) => this.onAuthChange?.(!!t));
  }

  clearAuth() {
    if (this.closed) return;
    this.fetchToken = null;
    this.onAuthRefused = null;
    this.pass = null;
    this.onAuthChange?.(false);
    this.refreshAll();
  }

  private async token(force: boolean): Promise<string | null> {
    if (!this.fetchToken) return null;
    try {
      return (await this.fetchToken({ forceRefreshToken: force })) ?? null;
    } catch {
      return null;
    }
  }

  /** A pass for Realtime is fetched again a minute before expiry.
   *  `asked`: fetched because a join was refused, so a refusal after it says the topic is refused, not the pass. */
  private pass: {
    token: string;
    expiresAt: number;
    workspaces: Set<string>;
    fetchedAt: number;
    asked: boolean;
  } | null = null;
  private passPromise: Promise<string | null> | null = null;
  /** The sign-in changed while nothing listened: the next topic joined hands Realtime a pass for the new one. */
  private renewPass = false;
  /** A pass on its way to Realtime. A channel joins once it has arrived: realtime-js puts the pass it holds into
   *  the join as it is sent, and the server refuses a join with none. */
  private authing: Promise<void> | null = null;
  /** When a refused join last asked for a pass, and how long the next refusal waits before asking again. */
  private passAskedAt = Number.NEGATIVE_INFINITY;
  private passWait = PASS_RETRY_MS;

  /** The connection for live changes. It is made when the first answer names a topic, and so is what it is made with: no page needs
   *  either to show its words. */
  private live(): Promise<RealtimeClient | null> {
    return (this.connecting ??= (async () => {
      if (!this.address) return null;
      const library = await realtimeLibrary(this.signal);
      if (!library || this.closed) return null;
      return (this.realtime = new library.RealtimeClient(this.address.url, this.address.options));
    })());
  }

  /** Runs `begin` once there is a connection. Returns what stops it, before or after. */
  whenLive(begin: (realtime: RealtimeClient) => () => void): () => void {
    let stopped = false;
    let stop: (() => void) | undefined;
    void this.live().then((realtime) => {
      if (realtime && !stopped && !this.closed) stop = begin(realtime);
    });
    return () => {
      stopped = true;
      stop?.();
    };
  }

  /** Hands Realtime a new pass, and holds new joins until it has it. */
  private renewAuth(asked: Promise<unknown>) {
    const authing: Promise<void> = Promise.all([this.live(), asked])
      .then(([realtime]) => realtime?.setAuth())
      .catch(() => {})
      .finally(() => {
        if (this.authing === authing) this.authing = null;
      });
    this.authing = authing;
  }

  /** Realtime refused a join, or a channel dropped with its socket. The pass may be one the server no longer
   *  takes: a core that restarted with another secret, or a server after a move or a restore. Ask for a new one
   *  and hand it to Realtime, which rejoins the channel with it by itself. One request covers every channel that
   *  failed together, so a pass fetched in the last few seconds is not asked for again, and refusals that go on
   *  ask less and less often. */
  private passRefused() {
    if (this.closed || !this.fetchToken || this.passPromise) return;
    const now = Date.now();
    const last = Math.max(this.passAskedAt, this.pass?.fetchedAt ?? Number.NEGATIVE_INFINITY);
    if (now - last < this.passWait) return;
    // Only a pass that came and was refused all the same makes the wait grow: one that could not be fetched (the
    // home away) says nothing about the topic.
    // A pass fetched on the way (near its end, or for a new workspace) says nothing either.
    if (this.pass?.asked && this.pass.fetchedAt >= this.passAskedAt)
      this.passWait = Math.min(this.passWait * 2, PASS_RETRY_MAX_MS);
    this.passAskedAt = now;
    this.renewAuth(this.realtimePass(true, true));
  }

  /** A join went through, or the home answers again after a gap: the next refusal may be a new pass's business. */
  private passAccepted() {
    this.passAskedAt = Number.NEGATIVE_INFINITY;
    this.passWait = PASS_RETRY_MS;
  }

  private realtimePass(force = false, asked = false): Promise<string | null> {
    if (!force && this.pass && this.pass.expiresAt - Date.now() > 60_000) return Promise.resolve(this.pass.token);
    this.passPromise ??= (async () => {
      try {
        const token = await this.token(false);
        if (!token) return (this.pass = null);
        const res = await this.transport.fetch('/api/realtime-token', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}` },
        });
        const pass = res.ok ? ((await res.json()) as { pass: { token: string; expiresAt: number } | null }).pass : null;
        if (!pass) return (this.pass = null);
        const claims = JSON.parse(atob(pass.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as {
          atlas_workspaces?: Record<string, true>;
        };
        this.pass = {
          ...pass,
          workspaces: new Set(Object.keys(claims.atlas_workspaces ?? {})),
          fetchedAt: Date.now(),
          asked,
        };
        return pass.token;
      } catch {
        return this.pass?.token ?? null;
      } finally {
        this.passPromise = null;
      }
    })();
    return this.passPromise.then((t) => t ?? null);
  }

  /* ------------------------------------------------------------ transport */

  private call(kind: Kind, name: string, args: any, keepalive = false, operationId?: string): Promise<Result> {
    if (this.closed) return Promise.resolve(unsent());
    // Over the limit: held back here, as the server would refuse it. Nothing ran, so a write is safe to make again.
    if (this.limitedUntil) return Promise.resolve(heldBack());
    if (kind === 'query') {
      return new Promise((resolve) => {
        this.queue.push({ kind, name, args, resolve });
        if (!this.flushing) {
          this.flushing = true;
          setTimeout(() => void this.flush(), 0);
        }
      });
    }
    if (kind === 'action') return this.post([{ kind, name, args }], false).then(([r]) => r);
    // One id for every attempt at this write: a resend after a lost response returns the first result.
    const opId = operationId ?? crypto.randomUUID();
    const send = () => this.post([{ kind, name, args, opId, ...(keepalive ? { keepalive } : {}) }], false).then(([r]) => r);
    // Mutations go out one request at a time, in the order they were made. The server runs the calls
    // of one request concurrently, so a retried earlier write could otherwise commit after a later one.
    const sent = this.mutations.then(send);
    this.mutations = sent.catch(() => {});
    return sent;
  }

  private async flush() {
    const batch = this.queue.splice(0, 64);
    this.flushing = false;
    if (this.queue.length) {
      this.flushing = true;
      setTimeout(() => void this.flush(), 0);
    }
    if (!batch.length) return;
    const results = await this.post(batch, true);
    batch.forEach((p, i) => p.resolve(results[i] ?? { status: 'error', errorMessage: 'No result', code: NETWORK }));
  }

  /** One request to /api/rpc. Queries only read, so a failed request is sent again. A mutation is sent
   *  again with the same id once the server has said it keeps receipts, since the server then returns
   *  the first result rather than running it twice; otherwise, and for actions, a write is sent once.
   *  A 401 is repeated with a fresh token, since the server rejects an unauthenticated request before
   *  running anything. */
  private async post(calls: Call[], resend: boolean): Promise<Result[]> {
    const body = JSON.stringify({
      calls: calls.map((c) => ({ kind: c.kind, path: c.name, args: this.encode(c.args), ...(c.opId ? { opId: c.opId } : {}) })),
    });
    const identified = calls.every((c) => c.opId);
    const failed = (message: string): Result[] => calls.map(() => ({ status: 'error', errorMessage: message, code: NETWORK }));
    // A write whose earlier attempt was lost may have been saved, whatever a later attempt is told.
    let lost = false;
    // Whether any attempt left the page: a write closed after that may have been saved.
    let dispatched = false;
    // The server refused the sign-in: the next attempt asks for a new token, not the one held.
    let refused = false;
    // An earlier attempt may have reached the server before the limit took effect.
    const limited = () => lost && !resend ? failed(UNCERTAIN) : calls.map(heldBack);
    const closedNow = (): Result[] =>
      calls.map(() =>
        dispatched && calls.some((c) => c.kind !== 'query')
          ? { status: 'error', errorMessage: CLOSED_UNCERTAIN_MESSAGE, code: CLOSED_UNCERTAIN }
          : unsent(),
      );
    for (let attempt = 0; ; attempt++) {
      if (this.closed) return closedNow();
      if (this.limitedUntil) return limited();
      const query = resend ? new AbortController() : null;
      // Whatever a page writes or runs, somebody asked for. Only its queries go on by themselves.
      const background = resend && !somebodyHere();
      try {
        const token = await this.token(refused);
        if (this.closed) return closedNow();
        if (this.limitedUntil) return limited();
        dispatched = true;
        if (!background) this.countedAt = Date.now();
        const hung = query ? setTimeout(() => this.hung(query), HANG_MS) : null;
        let res: Response;
        try {
          res = await this.transport.fetch('/api/rpc', {
            method: 'POST',
            // A request that never answers would hold up every write behind it, since writes go out one at a time.
            // Closing the client stops it too.
            signal: eitherSignal(AbortSignal.timeout(REQUEST_TIMEOUT_MS), this.lifetime.signal, query?.signal),
            headers: {
              'content-type': 'application/json',
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              ...(background ? { [BACKGROUND]: '1' } : {}),
            },
            body,
            ...(calls.some((c) => c.keepalive) ? { keepalive: true } : {}),
          });
        } finally {
          if (hung) clearTimeout(hung);
          if (query) {
            this.stuck.delete(query);
            this.waiting.delete(query);
          }
        }
        // Asleep or waking: nothing of this reached the workspace, so any of it may be sent again.
        if (res.status === 503 && res.headers.has(ASLEEP)) {
          if (background) {
            this.rest();
            return calls.map(() => ({ status: 'error', errorMessage: NOT_AWAKE, code: RESTING }));
          }
          if (attempt < WAKE_TRIES) {
            await new Promise((r) => setTimeout(r, WAKE_PAUSE_MS));
            continue;
          }
          if (resend) this.unanswered();
          return failed(lost ? UNCERTAIN : NOT_AWAKE);
        }
        // Over the per-caller limit: refused before anything ran, with an error for each call. Noted first, so what
        // the home answering again sets off below is held back too.
        const limit = res.status === 429 ? await this.readLimit(res, calls.length) : null;
        if (limit) this.limit(limit.wait);
        // Any answer at all, even a refusal, means the home is there.
        if (res.status < 500) {
          this.answers++;
          this.answered();
        }
        if (limit) return lost && !resend ? failed(UNCERTAIN) : limit.results;
        if (res.status === 401) {
          if (!refused) {
            refused = true;
            continue;
          }
          // A token fetched afresh was refused too: the sign-in has ended. The page goes to Sign in rather than
          // showing these calls' errors, when the sign-in can say so.
          if (token && this.onAuthRefused) this.onAuthRefused();
          // No token came at all: fetching it failed (the sign-in service away), which says nothing of the
          // sign-in. A query tries again as after a lost connection.
          else if (!token && this.onAuthRefused && resend) return failed('Could not fetch a sign-in token');
          const message = lost && !resend ? SIGNED_OUT_UNCERTAIN : 'Unauthenticated';
          return calls.map(() => ({ status: 'error', errorMessage: message, code: UNAUTHENTICATED }));
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const answer = (await res.json()) as { results: Result[]; receipts?: boolean };
        // Closed while the answer was read: nothing of it reaches a page that has moved on.
        if (this.closed) return closedNow();
        this.receipts = answer.receipts === true;
        return answer.results;
      } catch (e) {
        if (this.closed) return closedNow();
        // Stopped because the home is back: send it again at once, as the same try.
        if (query?.signal.aborted) {
          attempt--;
          continue;
        }
        lost = true;
        const again = resend || (identified && this.receipts);
        if (!again) return failed(UNCERTAIN);
        if (attempt >= 3) {
          // A query tried four times over about two seconds and its home never answered.
          if (resend) this.unanswered();
          return failed(resend ? (e as Error).message || 'Network error' : UNCERTAIN);
        }
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
      }
    }
  }

  /** A 429's answer for each call, and how long it asks to wait (ms). */
  private async readLimit(res: Response, calls: number): Promise<Limit> {
    const body = (await res.json().catch(() => null)) as { results?: Result[] } | null;
    const results =
      Array.isArray(body?.results) && body.results.length === calls
        ? body.results
        : Array.from({ length: calls }, heldBack);
    const seconds = Math.min(
      LIMIT_MAX_S,
      retryAfterSeconds(res.headers.get('retry-after'), Date.now()) ?? LIMIT_WAIT_S,
    );
    const wait = Math.max(1, seconds) * 1000;
    return { results, wait: wait + Math.floor(Math.random() * Math.min(LIMIT_SPREAD_MAX_MS, wait * LIMIT_SPREAD)) };
  }

  /** The server refused this caller for too many requests: send nothing for `wait` ms, then ask once for every
   *  query shown. A later refusal with a longer wait moves the time on; a shorter one does not bring it back. */
  private limit(wait: number) {
    if (this.closed) return;
    const until = Date.now() + wait;
    if (until <= this.limitedUntil) return;
    this.limitedUntil = until;
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = setTimeout(() => this.unlimit(), wait);
    this.tell();
  }

  private unlimit() {
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    if (!this.limitedUntil || this.closed) return;
    this.limitedUntil = 0;
    this.tell();
    this.refreshAll();
  }

  /** When the client asks the server again after it refused too many requests (ms since the epoch), or null. */
  get retryingAt(): number | null {
    return this.limitedUntil || null;
  }

  /* ------------------------------------------------------------ whether the home answers */

  /** Whether the home answers. False after a query has given up on it (its server or the app on this computer
   *  is down or still starting), until any request is answered again. The page stays as it was meanwhile. */
  get isAnswering(): boolean {
    return this.answering;
  }

  /** Run `fn` whenever `isAnswering` or `retryingAt` changes. Returns a function that stops it. */
  onAnswering(fn: () => void): () => void {
    this.answeringListeners.add(fn);
    return () => this.answeringListeners.delete(fn);
  }

  /** Try the home again now, for a "Try again" button: every query shown is asked for again at once, also while
   *  the server's wait for too many requests runs. If it still refuses, it says how long again. */
  retryNow() {
    if (this.closed) return;
    if (this.limitedUntil) return this.unlimit();
    this.probeDelay = PROBE_FIRST_MS;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    if (this.answering) return this.refreshAll();
    return this.probe();
  }

  /** The home is there and sleeps. Nothing on the page is wrong, so say nothing and stop asking. */
  private rest() {
    if (this.closed) return;
    this.resting = true;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.setAnswering(true);
  }

  /** Somebody is at the window. Wake what sleeps, and keep it awake while they only read or type. */
  private somebody() {
    if (this.closed) return;
    if (this.resting) {
      this.resting = false;
      this.refreshAll();
    } else if (Date.now() - this.countedAt >= HERE_MS) {
      const shown = [...this.entries.values()].find((e) => e.watchers && !e.inflight);
      if (!shown) return;
      this.countedAt = Date.now();
      void this.fetchEntry(shown);
    }
  }

  private setAnswering(answering: boolean) {
    if (this.answering === answering || this.closed) return;
    this.answering = answering;
    this.tell();
  }

  private tell() {
    for (const fn of [...this.answeringListeners]) fn();
  }

  private unanswered() {
    if (this.closed) return;
    const was = this.answering;
    this.setAnswering(false);
    if (was) {
      this.probeDelay = PROBE_FIRST_MS;
      this.probeLater();
    }
  }

  private answered() {
    if (this.answering || this.closed) return;
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    this.setAnswering(true);
    this.passAccepted();
    // Back again: what the page shows may have changed meanwhile, and queries waiting on a long retry
    // pause should not keep it waiting. The realtime socket reconnects by itself.
    this.askAgain();
  }

  /** Leave a slow query on a healthy server alone. A fresh probe may answer before the query does. */
  private askAgain() {
    for (const query of this.stuck) query.abort();
    this.stuck.clear();
    for (const e of this.entries.values()) {
      if (e.watchers && !e.inflight) void this.fetchEntry(e);
    }
  }

  private hung(query: AbortController) {
    if (this.closed) return;
    // Already marked down: the recovery probe is running. Restarting this query on its next answer would stop a
    // slow query sent after the home came back, every time it passed the hang time.
    if (!this.answering) return void this.waiting.add(query);
    this.stuck.add(query);
    const before = this.answers;
    void this.probeHome().then((answers) => {
      if (answers || this.answers !== before) this.stuck.delete(query);
      else if (this.stuck.has(query)) this.unanswered();
    });
  }

  /** One small request that only asks whether the home answers: its public settings, or a remote home's health
   *  check. No limit counts it, and it never waits behind a request that hangs. */
  private probeHome(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.probing ??= (async () => {
      const stop = new AbortController();
      const timer = setTimeout(() => stop.abort(), PROBE_TIMEOUT_MS);
      try {
        const res = await this.transport.fetch(this.transport.remote ? '/healthz' : '/api/config', {
          cache: 'no-store',
          ...(somebodyHere() ? {} : { headers: { [BACKGROUND]: '1' } }),
          signal: eitherSignal(stop.signal, this.lifetime.signal),
        });
        return res.status < 500 || res.headers.has(ASLEEP);
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        stop.abort();
        this.probing = null;
      }
    })();
    return this.probing;
  }

  /** While the home does not answer, probe it now. Its address answering is not yet an answer to the page (its
   *  database may be down), so the page is asked for again and the bar goes once a request of it is answered
   *  (answered). Until then the probe goes on, less and less often. */
  private async probe() {
    const answers = await this.probeHome();
    if (this.closed || this.answering) return;
    if (answers) this.askAgain();
    else {
      // The home is still away, so a query that has waited this long is not merely slow.
      for (const query of this.waiting) this.stuck.add(query);
      this.waiting.clear();
    }
    this.probeLater();
    return answers;
  }

  /** While the home does not answer, probe it with growing pauses: one small request each time, however many
   *  queries the page has. */
  private probeLater() {
    if (this.probeTimer || this.closed) return;
    const delay = this.probeDelay;
    this.probeDelay = Math.min(PROBE_MAX_MS, this.probeDelay * 2);
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.answering || this.closed) return;
      void this.probe();
    }, delay);
  }

  /* ------------------------------------------------------------ queries */

  private entry(name: string, args: any): Entry {
    const key = keyOf(name, args);
    let e = this.entries.get(key);
    if (!e) this.entries.set(key, (e = new Entry(key, name, args)));
    return e;
  }

  /** `theirs`: only because somebody else changed something. */
  private fetchEntry(e: Entry, change?: At, theirs = false): Promise<void> {
    if (e.inflight) {
      e.since = e.again ? later(e.since, change) : change;
      e.again = true;
      e.hurry ||= !theirs;
      return e.inflight;
    }
    e.inflight = (async () => {
      let { loaded, value, error } = e;
      const show = () => {
        if (loaded === e.loaded && value === e.value && error === e.error) return;
        ({ loaded, value, error } = e);
        this.emit(e);
      };
      do {
        e.again = false;
        e.hurry = false;
        e.stale = false;
        const r = await this.call('query', e.name, e.args);
        // A client closed while this was on its way keeps nothing from its home.
        if (this.closed) {
          e.inflight = null;
          return;
        }
        if (r.status === 'success') {
          // Refetches are frequent (a write to a table, a reconnect, a tab coming back) and most return
          // what is already shown. Keep the same value then, so no component renders again for nothing.
          const raw = JSON.stringify(r.value);
          if (!e.loaded || e.error || raw !== e.raw) {
            e.value = this.decode(r.value);
            e.raw = raw;
          }
          e.error = null;
          e.failures = 0;
          this.setDeps(e, r.deps ?? []);
          e.loaded = true;
          e.readAt = Date.now();
          e.at = r.at ?? null;
          e.rest = Date.now() + Math.min((r.ms ?? 0) * REST_TIMES, REST_MOST_MS);
          if (e.again && has(e.at, e.since)) e.again = false;
          // A change heard before this answer said which topics it reads.
          if (e.deps.some((d) => this.missed(e.at, d))) e.again = true;
          if (e.again && !e.hurry && this.mustRest(e)) e.again = false;
        } else if (
          r.code === RESTING ||
          r.code === NETWORK ||
          r.code === RATE_LIMITED ||
          (r.code === UNAUTHENTICATED && this.onAuthRefused)
        ) {
          // The connection failed, or the server refused the request before running it, not the query. Keep what
          // was shown and try again: soon, or once the server's wait for too many requests is over, or never for a
          // sign-in that has ended, which takes the page to Sign in. Nothing is thrown into the UI: an error thrown
          // while rendering unmounts the whole app. A sleeping workspace is asked again when somebody is back.
          e.stale = true;
          if (r.code === NETWORK || (r.code === RATE_LIMITED && !this.limitedUntil)) this.retryLater(e);
        } else {
          e.error = toError(r);
          e.stale = true;
          e.loaded = true;
        }
        // Where nothing was shown, an answer a change has just passed by is still something to show while it is asked again.
        if (!loaded && !e.error) show();
      } while (e.again);
      e.inflight = null;
      show();
    })();
    return e.inflight;
  }

  /** Whether an answer is resting after what it cost. It is then out of date, and asked for once it has rested. */
  private mustRest(e: Entry) {
    const left = e.rest - Date.now();
    if (left <= 0) return false;
    e.stale = true;
    e.restTimer ??= setTimeout(() => {
      e.restTimer = null;
      if (!this.unseen() && !this.closed && e.stale && e.watchers && !e.inflight) void this.fetchEntry(e, undefined, true);
    }, left);
    return true;
  }

  private emit(e: Entry) {
    for (const l of [...e.listeners]) l();
  }

  /** After a connection failure, fetch again with growing pauses (1s up to 30s) while anything watches it. */
  private retryLater(e: Entry) {
    // While the home is not answering, its probe asks for every query at once (probeLater).
    if (e.retryTimer || this.closed || !this.answering) return;
    const delay = Math.min(30_000, 1_000 * 2 ** e.failures++);
    e.retryTimer = setTimeout(() => {
      e.retryTimer = null;
      if (e.watchers > 0 && !e.inflight) void this.fetchEntry(e);
    }, delay);
  }

  // Cloud guests cannot subscribe to workspace-wide changes. Refresh only
  // the queries on screen while their window is visible.
  watchGuestProjects() {
    const refresh = () => {
      if (!this.closed && !document.hidden) this.refreshAll();
    };
    const timer = window.setInterval(refresh, 15_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }

  /** Fetch everything on show again, and the rest when it is next shown. */
  refreshAll() {
    for (const e of this.entries.values()) {
      e.stale = true;
      if (e.watchers > 0 || e.inflight) void this.fetchEntry(e);
    }
  }

  /** Fetch a query again now, for a change that sends no notice. Nothing happens if nobody is showing it. */
  refresh(ref: any, args: any) {
    const e = this.entry(nameOf(ref), args ?? {});
    if (e.watchers > 0 && !e.inflight) void this.fetchEntry(e);
  }

  /** The same for every set of arguments a query is shown with, such as the pages of one list. */
  refreshEach(ref: any) {
    const name = nameOf(ref);
    for (const e of this.entries.values()) if (e.name === name && e.watchers > 0 && !e.inflight) void this.fetchEntry(e);
  }

  /** Fetch a query once into the cache, so a component that subscribes soon after renders at
   *  once. It does not subscribe: nothing refetches it until someone does. */
  prefetch(ref: any, args: any) {
    const e = this.entry(nameOf(ref), args ?? {});
    if ((e.loaded && !e.stale) || e.inflight) return;
    void this.fetchEntry(e).then(() => this.evictLater(e));
  }

  /** Whether an answer has a link to a file in it, or was put together here, where nobody looked. */
  private hasLinks(e: Entry) {
    return e.raw?.includes('/api/storage/') ?? true;
  }

  private evictLater(e: Entry) {
    if (this.closed || e.watchers || e.eviction) return;
    e.eviction = setTimeout(() => this.evict(e), this.hasLinks(e) ? LINK_MS : KEEP_MS);
    this.idle.add(e);
    if (this.idle.size > KEEP_MOST) for (const first of this.idle) return this.evict(first);
  }

  private wanted(e: Entry) {
    if (e.eviction) clearTimeout(e.eviction);
    e.eviction = null;
    this.idle.delete(e);
  }

  private evict(e: Entry) {
    this.wanted(e);
    if (e.inflight) {
      void e.inflight.then(() => this.evictLater(e));
      return;
    }
    this.setDeps(e, []);
    this.entries.delete(e.key);
  }

  /** Subscribe to a query; `onChange` runs whenever its value (or error) changes. */
  prime(ref: any, args: any, value: any, source: { ref: any; args: any }) {
    const e = this.entry(nameOf(ref), args);
    if (e.loaded) return;
    const from = this.entries.get(keyOf(nameOf(source.ref), source.args));
    e.value = value;
    e.raw = null;
    e.loaded = true;
    e.stale = false;
    if (from) {
      this.setDeps(e, from.deps);
      e.at = from.at;
    }
  }

  subscribe(name: string, args: any, onChange: () => void): () => void {
    if (this.closed) return () => {};
    const e = this.entry(name, args);
    const old = e.eviction && (name === 'databases:view' || (this.hasLinks(e) && Date.now() - e.readAt > LINK_MS));
    this.wanted(e);
    e.listeners.add(onChange);
    e.watchers++;
    if ((old || !e.loaded || e.stale) && !e.inflight) void this.fetchEntry(e);
    return () => {
      e.listeners.delete(onChange);
      e.watchers--;
      this.evictLater(e);
    };
  }

  /** The current value: optimistic overlays first, then the server's. */
  current(name: string, args: any): { value: any; error: Error | null; loaded: boolean } {
    const key = keyOf(name, args);
    for (let i = this.overlays.length - 1; i >= 0; i--) {
      if (this.overlays[i].values.has(key))
        return { value: this.overlays[i].values.get(key), error: null, loaded: true };
    }
    const e = this.entries.get(key);
    return e ? { value: e.value, error: e.error, loaded: e.loaded } : { value: undefined, error: null, loaded: false };
  }

  /** Forget the queries that failed, so they show as loading and are fetched again. An error
   *  boundary's "Try again" calls this; otherwise the same error would be thrown straight back. */
  retryFailed() {
    for (const e of this.entries.values()) {
      if (!e.error) continue;
      e.error = null;
      e.loaded = false;
      e.stale = true;
      if (e.watchers > 0 && !e.inflight) void this.fetchEntry(e);
      this.emit(e);
    }
  }

  /* ------------------------------------------------------------ realtime */

  /** Whether this run of the core has told of a change since `read` to something the answer came from. */
  private missed(read: At | null, { topic, tables }: Dep) {
    const told = this.topics.get(topic);
    const since = (change?: At) => !!change && read?.[0] === change[0] && !has(read, change);
    return !!told && (since(told.at) || tables.some((t) => since(told.tables.get(t))));
  }

  private setDeps(e: Entry, deps: Dep[]) {
    const before = new Set(e.deps.map((d) => d.topic));
    const after = new Set(deps.map((d) => d.topic));
    e.deps = deps;
    for (const t of after) if (!before.has(t)) this.join(t);
    for (const t of before) if (!after.has(t)) this.leave(t);
  }

  private join(topic: string) {
    const have = this.topics.get(topic);
    if (have) {
      have.count++;
      return;
    }
    if (!this.address || this.closed) return;
    // The first topic since the sign-in changed: a query has named it, so the person's row exists and the
    // server grants a pass. A socket that is not open yet waits for this rather than ask a second time.
    if (this.renewPass) {
      this.renewPass = false;
      this.renewAuth(this.realtimePass());
    }
    // A topic in a workspace the pass does not name yet (one just joined or created) needs a
    // fresh pass before Realtime will accept the subscription.
    const home = /^atlas-w([^-]+)-/.exec(topic)?.[1];
    if (home && this.pass && !this.pass.workspaces.has(home)) this.renewAuth(this.realtimePass(true));
    const told: { channel?: RealtimeChannel; count: number; tables: Map<string, At> } = { count: 1, tables: new Map() };
    this.topics.set(topic, told);
    void (async () => {
      const realtime = await this.live();
      await this.authing;
      // Unless it was left, or the client closed, while the connection or the pass was on its way.
      if (!realtime || this.closed || this.topics.get(topic) !== told) return;
      const channel = realtime.channel(topic, { config: { broadcast: { self: false }, private: true } });
      told.channel = channel;
      channel.on('broadcast', { event: 'changed' }, (msg) =>
        this.changed(topic, (msg.payload?.tables as string[]) ?? [], msg.at as At | undefined),
      );
      channel.subscribe((status) => {
        // A write made before this subscription was live was never broadcast to us, and after a reconnect
        // anything may have changed while we were away. The core says when the topic last changed, so only an
        // answer from before that is asked for again. An older core does not say: then it is every one.
        if (status === SUBSCRIBED) {
          this.passAccepted();
          const at = (channel.joinPush?.receivedResp as { response?: { changed?: At } } | null)?.response?.changed;
          this.heard(topic, null, at);
          if (!this.unseen()) void Promise.allSettled(this.invalidate([{ topic, tables: null, at }]));
        }
        // Refused, or dropped with the socket: Realtime tries the join again by itself, with the pass it holds
        // by then, so make sure that is one the server takes.
        else if (status === CHANNEL_ERROR && this.topics.get(topic)?.channel === channel) this.passRefused();
      });
    })();
  }

  private leave(topic: string) {
    const have = this.topics.get(topic);
    if (!have) return;
    if (--have.count > 0) return;
    this.topics.delete(topic);
    if (have.channel) void this.realtime?.removeChannel(have.channel);
  }

  private changes = new Map<string, { tables: Set<string>; at?: At }>();
  private changeTimer: ReturnType<typeof setTimeout> | null = null;

  private heard(topic: string, tables: string[] | null, at?: At) {
    const have = this.topics.get(topic);
    if (!have || !at) return;
    if (!tables) have.at = at;
    // A single row, `databaseRow:…`, always comes with its table's name.
    else for (const t of tables) if (!t.includes(':')) have.tables.set(t, at);
  }

  /** Combine broadcasts across topics. The writer still refreshes immediately on acknowledgement. */
  private changed(topic: string, tables: string[], at?: At) {
    if (this.closed) return;
    this.heard(topic, tables, at);
    if (this.unseen()) return;
    const pending = this.changes.get(topic);
    this.changes.set(topic, {
      tables: new Set([...(pending?.tables ?? []), ...tables]),
      at: pending ? later(pending.at, at) : at,
    });
    if (this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      const writes = Array.from(this.changes, ([topic, { tables, at }]) => ({ topic, tables: [...tables], at }));
      this.changes.clear();
      void Promise.allSettled(this.invalidate(writes, true));
    }, 50);
  }

  private invalidate(writes: { topic: string; tables: string[] | null; at?: At }[], theirs = false): Promise<void>[] {
    const out: Promise<void>[] = [];
    const databaseEntries: Entry[] = [];
    const rowIds = new Set(
      writes.flatMap((w) => (w.tables ?? []).filter((t) => t.startsWith('databaseRow:')).map((t) => t.slice(12))),
    );
    for (const e of this.entries.values()) {
      const heard = writes.filter(
        ({ topic, tables, at }) =>
          !has(e.at, at) &&
          e.deps.some((d) => d.topic === topic && (tables === null || d.tables.some((t) => tables.includes(t)))),
      );
      if (!heard.length) continue;
      if (!e.watchers && !e.inflight) {
        e.stale = true;
        continue;
      }
      if (
        ['databases:view', 'databases:open', 'databaseLinked:open'].includes(e.name) &&
        (e.loaded || e.inflight) &&
        (e.name !== 'databaseLinked:open' || (e.value?.status === 'ready' && e.value.initial)) &&
        rowIds.size &&
        !writes.some((w) => w.tables?.includes('databaseSchema'))
      ) {
        databaseEntries.push(e);
        continue;
      }
      // Metadata refresh resets the page window after a schema change. Old cursors
      // may have a different type, so retire them without fetching against the new schema.
      if (
        e.name === 'databases:view' &&
        writes.some((w) => w.tables?.includes('databaseSchema') && e.deps.some((d) => d.topic === w.topic))
      ) {
        e.stale = true;
        continue;
      }
      // Navigation keeps queries cached briefly. Writes must invalidate those
      // too, so subscribing again fetches the current value.
      e.stale = true;
      if (theirs && !e.inflight && this.mustRest(e)) continue;
      out.push(this.fetchEntry(e, heard.map((w) => w.at).reduce(later), theirs));
    }
    if (databaseEntries.length) {
      const patch = this.databasePatches.then(() => this.patchDatabaseEntries(databaseEntries, [...rowIds]));
      this.databasePatches = patch.catch(() => {});
      out.push(patch);
    }
    return out;
  }

  private async patchDatabaseEntries(entries: Entry[], rowIds: string[]) {
    await Promise.all(entries.flatMap((e) => (e.inflight ? [e.inflight] : [])));
    const requestOf = (e: Entry): ViewRequest => (e.args.request ?? e.value.request) as ViewRequest;
    const groups = new Map<string, Entry[]>();
    for (const e of entries) {
      const { cursor: _cursor, limit: _limit, ...request } = requestOf(e);
      const key = keyOf('databases:changedRows', { databaseId: e.args.databaseId, request });
      groups.set(key, [...(groups.get(key) ?? []), e]);
    }
    await Promise.all(
      [...groups.values()].map(async (pages) => {
        const first = pages[0];
        const { cursor: _cursor, limit: _limit, ...request } = requestOf(first);
        const dirty = new Set(rowIds);
        const refresh = new Set(rowIds);
        if (request.nested) {
          // A parent's values also determine its loaded descendants' sort keys and context.
          for (const e of pages) {
            const value = (e.name !== 'databases:view' ? e.value?.initial : e.value) as ViewResult | undefined;
            for (const row of value?.rows ?? [])
              if (row.ancestors?.some((id) => dirty.has(id))) refresh.add(row._id);
          }
        }
        const changed = [...refresh];
        for (let start = 0; start < changed.length; start += 500) {
          const ids = changed.slice(start, start + 500);
          const result = await this.call('query', 'databases:changedRows', {
            databaseId: first.args.databaseId,
            request,
            rowIds: ids,
          });
          for (const e of pages) {
            if (result.status === 'error') {
              if (result.code === NETWORK || result.code === RATE_LIMITED) {
                // Fetched again soon, or once the wait for too many requests is over.
                e.stale = true;
                if (result.code === NETWORK || !this.limitedUntil) this.retryLater(e);
              } else {
                e.error = toError(result);
                this.emit(e);
              }
              continue;
            }
            if (this.closed) return;
            const delta = this.decode(result.value) as ViewResult & {
              databaseState?: { rowCount: number; conversion?: unknown };
            };
            const value = (e.name !== 'databases:view' ? e.value.initial : e.value) as ViewResult;
            const pageRequest = requestOf(e);
            const lower = pageRequest.cursor ? cursorKeys(pageRequest.cursor) : null;
            const upper =
              value.cursor && value.rows.length ? rowKeys(value.rows[value.rows.length - 1], request) : null;
            const rows = [
              ...value.rows.filter((r) => !ids.includes(r._id)),
              ...delta.rows.filter((r) => {
                const keys = rowKeys(r, request);
                return (
                  (!lower || compareKeys(keys, lower, request) > 0) &&
                  (!upper || compareKeys(keys, upper, request) <= 0)
                );
              }),
            ].sort((a, b) => compareKeys(rowKeys(a, request), rowKeys(b, request), request));
            let patched = {
              ...value,
              rows: rows.slice(0, pageRequest.limit ?? 100),
              cursor:
                rows.length > (pageRequest.limit ?? 100) && delta.fingerprint
                  ? encodeCursor(delta.fingerprint, rowKeys(rows[(pageRequest.limit ?? 100) - 1], request))
                  : value.cursor,
              total: delta.total,
              groups: delta.groups,
              groupsTotal: delta.groupsTotal,
              groupsTruncated: delta.groupsTruncated,
              aggregates: delta.aggregates,
            };
            if (request.nested) {
              const matches = value.rows.filter((r) => !r.contextOnly && !ids.includes(r._id));
              const oldMatches = value.rows.filter((r) => !r.contextOnly);
              const upperRow = oldMatches[oldMatches.length - 1];
              const upperKeys = value.cursor && upperRow ? rowKeys(upperRow, request) : null;
              for (const row of delta.rows) if (!row.contextOnly) {
                const keys = rowKeys(row, request);
                if ((!lower || compareKeys(keys, lower, request) > 0) && (!upperKeys || compareKeys(keys, upperKeys, request) <= 0)) matches.push(row);
              }
              const unique = [...new Map(matches.map((r) => [r._id, r])).values()].sort((a, b) => compareKeys(rowKeys(a, request), rowKeys(b, request), request));
              const selected = unique.slice(0, pageRequest.limit ?? 100);
              const needed = new Set(selected.flatMap((r) => r.ancestors ?? []));
              const selectedIds = new Set(selected.map((r) => r._id));
              const available = new Map([...value.rows, ...delta.rows].map((r) => [r._id, r]));
              const context = [...needed].filter((id) => !selectedIds.has(id)).flatMap((id) => { const row = available.get(id); return row ? [{ ...row, contextOnly: true }] : []; });
              patched = { ...patched, rows: [...selected, ...context].sort((a, b) => compareKeys(rowKeys(a, request), rowKeys(b, request), request)), cursor: unique.length > (pageRequest.limit ?? 100) && delta.fingerprint ? encodeCursor(delta.fingerprint, rowKeys(selected[selected.length-1], request)) : value.cursor };
            }
            e.raw = null;
            e.value =
              e.name !== 'databases:view'
                ? { ...e.value, database: { ...e.value.database, ...delta.databaseState }, initial: patched }
                : patched;
            e.error = null;
            e.stale = false;
            this.emit(e);
          }
        }
      }),
    );
  }

  /* ------------------------------------------------------------ the Convex client API */

  /** A closed client's answers are refused, never handed to a page that has moved on to another home:
   *  `code` says whether the call was sent (`closed`) or may have run (`closed-uncertain`). */
  private ensureOpen(kind: Kind) {
    if (this.closed) throw new HomeClosedError(kind === 'query' ? CLOSED : CLOSED_UNCERTAIN);
  }

  async query(ref: any, args?: any): Promise<any> {
    const r = await this.call('query', nameOf(ref), args ?? {});
    if (r.status === 'error') throw toError(r);
    this.ensureOpen('query');
    return this.decode(r.value);
  }

  async mutation(
    ref: any,
    args?: any,
    opts?: {
      /** It may return a function, which is given the server's answer before the optimistic value gives way to the
       *  server's: a row shown at once can then keep its place (and whatever is open on it) when its copy arrives. */
      optimisticUpdate?: (store: LocalStore, args: any) => void | ((value: any) => void);
      /** The request outlives the page, for a write made as the page closes. */
      keepalive?: boolean;
      /** A write that can be retried from a saved draft keeps its original id. */
      opId?: string;
    },
  ): Promise<any> {
    const name = nameOf(ref);
    const update = opts?.optimisticUpdate;
    const overlay: Overlay | null = update ? { values: new Map(), apply: (store) => update(store, args ?? {}) } : null;
    let onAnswer: void | ((value: any) => void) = undefined;
    if (overlay) {
      const touched = new Set<string>();
      this.overlays.push(overlay);
      try {
        onAnswer = overlay.apply(this.localStore(overlay, touched));
      } catch (error) {
        this.overlays.pop();
        throw error;
      }
      for (const k of touched) {
        const e = this.entries.get(k);
        if (e) this.emit(e);
      }
    }
    const drop = (refused = false) => {
      if (!overlay) return;
      const index = this.overlays.indexOf(overlay);
      if (index < 0) return;
      const touched = new Set(overlay.values.keys());
      const later = this.overlays.splice(index);
      // A later edit may have copied this one into its own list. Rebuild it without the refused edit.
      for (const next of later.slice(1)) {
        const replay = refused && [...next.values.keys()].some((k) => touched.has(k));
        this.overlays.push(next);
        if (!replay) continue;
        for (const k of next.values.keys()) touched.add(k);
        next.values.clear();
        try {
          next.apply(this.localStore(next, touched));
        } catch (error) {
          // A broken preview must not lose the later writes or hide the original refusal.
          next.values.clear();
          console.error(error);
        }
      }
      for (const k of touched) {
        const e = this.entries.get(k);
        if (e) this.emit(e);
      }
    };
    const r = await this.call('mutation', name, args ?? {}, opts?.keepalive, opts?.opId);
    if (r.status === 'error') {
      drop(true);
      throw toError(r);
    }
    this.ensureOpen('mutation');
    const value = this.decode(r.value);
    try {
      if (typeof onAnswer === 'function') onAnswer(value);
    } catch (e) {
      // A broken callback must not keep the optimistic value on screen for good.
      console.error(e);
    }
    // Keep the optimistic value until the real one has arrived.
    await Promise.allSettled(this.invalidate((r.writes ?? []).map((w) => ({ ...w, at: r.at }))));
    drop();
    this.ensureOpen('mutation');
    return value;
  }

  async action(ref: any, args?: any): Promise<any> {
    const r = await this.call('action', nameOf(ref), args ?? {});
    if (r.status === 'error') throw toError(r);
    this.ensureOpen('action');
    void Promise.allSettled(this.invalidate((r.writes ?? []).map((w) => ({ ...w, at: r.at }))));
    return this.decode(r.value);
  }

  watchQuery(ref: any, args?: any) {
    const name = nameOf(ref);
    const a = args ?? {};
    return {
      onUpdate: (cb: () => void) => this.subscribe(name, a, cb),
      localQueryResult: () => {
        const c = this.current(name, a);
        if (c.error) throw c.error;
        return c.loaded ? c.value : undefined;
      },
      journal: () => undefined,
    };
  }

  private localStore(overlay: { values: Map<string, any> }, touched: Set<string>): LocalStore {
    return {
      getQuery: (ref: any, args?: any) => {
        const c = this.current(nameOf(ref), args ?? {});
        return c.loaded ? c.value : undefined;
      },
      setQuery: (ref: any, args: any, value: any) => {
        const key = keyOf(nameOf(ref), args ?? {});
        overlay.values.set(key, value);
        touched.add(key);
      },
      getAllQueries: (ref: any) => {
        const name = nameOf(ref);
        return [...this.entries.values()]
          .filter((e) => e.name === name)
          .map((e) => ({ args: e.args, value: this.current(name, e.args).value }));
      },
    };
  }

  /** Whether `close()` has run: such a client sends nothing and keeps nothing. */
  get isClosed(): boolean {
    return this.closed;
  }

  /** Let go of the home: its channels and socket, every cached query and optimistic value, retries and
   *  queued calls, the sign-in and the listeners. Nothing from this client reaches the next one. */
  async close() {
    if (this.closed) return;
    for (const t of [...this.topics.keys()]) {
      const have = this.topics.get(t);
      this.topics.delete(t);
      if (have?.channel) void this.realtime?.removeChannel(have.channel);
    }
    this.closed = true;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changes.clear();
    this.lifetime.abort(new HomeClosedError(CLOSED));
    this.stuck.clear();
    this.waiting.clear();
    for (const fn of [...this.closers]) {
      try {
        fn();
      } catch {
        /* one closer's failure does not stop the rest */
      }
    }
    this.closers.clear();
    for (const e of this.entries.values()) {
      if (e.retryTimer) clearTimeout(e.retryTimer);
      if (e.restTimer) clearTimeout(e.restTimer);
      e.retryTimer = null;
      if (e.eviction) clearTimeout(e.eviction);
      e.listeners.clear();
      e.deps = [];
    }
    this.entries.clear();
    this.idle.clear();
    this.overlays = [];
    for (const p of this.queue.splice(0)) p.resolve(unsent());
    if (this.probeTimer) clearTimeout(this.probeTimer);
    this.probeTimer = null;
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
    this.answeringListeners.clear();
    this.fetchToken = null;
    this.onAuthChange = null;
    this.onAuthRefused = null;
    this.pass = null;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
      window.removeEventListener('online', this.onOnline);
    }
    await this.realtime?.disconnect();
  }
}

export type LocalStore = {
  getQuery: (ref: any, args?: any) => any;
  setQuery: (ref: any, args: any, value: any) => void;
  getAllQueries: (ref: any) => { args: any; value: any }[];
};
