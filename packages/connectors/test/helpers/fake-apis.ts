// Stand-ins for the upstream APIs the Phase 3B connectors call: Google's token endpoint, the Gmail
// API (a mailbox with a history log), the Calendar API (calendars and events) and Stripe's balance
// transactions. Each records the calls it got, so tests can check what was asked and how.

export interface Call {
  method: string;
  url: URL;
  auth: string | null;
  body: string;
}

import { CALENDARLIST_READONLY_SCOPE, GOOGLE_CONNECTOR_SCOPES, GOOGLE_SCOPES } from '../../src/runtime/google-oauth.js';

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');

// ---- Google OAuth token endpoint ----

export interface FakeToken {
  issued: string[];
  forms: URLSearchParams[];
  /** Answer the next refreshes with this instead. */
  fail?: { status: number; body: unknown };
  expiresIn: number;
  /**
   * The scope a refresh token was granted, as Google echoes it on every refresh. Default: the
   * calendar scope for a token whose name says "cal", the Gmail scope otherwise.
   */
  scopeOf: (refreshToken: string) => string;
  /** The scope each issued access token carries, for the API fakes to enforce. */
  tokenScopes: Map<string, string>;
  handle(call: Call): Response;
}

export function fakeToken(): FakeToken {
  let n = 0;
  const t: FakeToken = {
    issued: [],
    forms: [],
    expiresIn: 3600,
    scopeOf: (r) => (/cal/i.test(r) ? GOOGLE_CONNECTOR_SCOPES.calendar.join(' ') : GOOGLE_SCOPES.gmail),
    tokenScopes: new Map(),
    handle(call) {
      const form = new URLSearchParams(call.body);
      t.forms.push(form);
      if (t.fail) return json(t.fail.body, t.fail.status);
      if (form.get('grant_type') !== 'refresh_token' || !form.get('refresh_token')) return json({ error: 'unsupported_grant_type' }, 400);
      const token = `ya29.fake-access-token-${++n}`;
      t.issued.push(token);
      const scope = t.scopeOf(form.get('refresh_token')!);
      t.tokenScopes.set(token, scope);
      return json({ access_token: token, expires_in: t.expiresIn, token_type: 'Bearer', scope });
    },
  };
  return t;
}

// ---- Gmail ----

export interface Mail {
  id: string;
  from: string;
  subject: string;
  /** Received at (ms). */
  at: number;
  plain?: string;
  html?: string;
  labels?: string[];
  /**
   * The Authentication-Results headers, topmost first; default: Gmail's own, with DKIM and DMARC
   * passing for the From domain.
   */
  auth?: string | string[] | null;
  /** A second From header, after the first. */
  extraFrom?: string;
}

export interface FakeGmail {
  mails: Map<string, Mail>;
  /** History log: [historyId, message id]. */
  log: Array<[number, string]>;
  historyId: number;
  /** History ids at or below this are expired (404). */
  expiredBelow: number;
  queries: string[];
  add(m: Mail): void;
  handle(call: Call): Response;
}

const domainOf = (from: string) => /@([^>\s]+)/.exec(from)?.[1]?.toLowerCase() ?? 'unknown';

function messageJson(m: Mail, format: string | null) {
  const auth = m.auth === undefined ? `mx.google.com; dkim=pass header.i=@${domainOf(m.from)} header.s=s1; spf=pass smtp.mailfrom=${domainOf(m.from)}; dmarc=pass (p=REJECT) header.from=${domainOf(m.from)}` : m.auth;
  const headers = [
    { name: 'From', value: m.from },
    ...(m.extraFrom ? [{ name: 'From', value: m.extraFrom }] : []),
    { name: 'Subject', value: m.subject },
    ...(auth ? [auth].flat().map((value) => ({ name: 'Authentication-Results', value })) : []),
  ];
  const base = { id: m.id, threadId: m.id, labelIds: m.labels ?? ['INBOX'], internalDate: String(m.at), sizeEstimate: 4000 };
  if (format === 'metadata') return { ...base, payload: { mimeType: 'multipart/alternative', headers } };
  const parts = [];
  if (m.plain !== undefined) parts.push({ mimeType: 'text/plain', body: { size: m.plain.length, data: b64url(m.plain) } });
  if (m.html !== undefined) parts.push({ mimeType: 'text/html', body: { size: m.html.length, data: b64url(m.html) } });
  return { ...base, payload: { mimeType: 'multipart/alternative', headers, body: { size: 0 }, parts } };
}

export function fakeGmail(start = 1000): FakeGmail {
  const g: FakeGmail = {
    mails: new Map(),
    log: [],
    historyId: start,
    expiredBelow: 0,
    queries: [],
    add(m) {
      g.mails.set(m.id, m);
      g.log.push([++g.historyId, m.id]);
    },
    handle(call) {
      const path = call.url.pathname.replace('/gmail/v1/users/me', '');
      if (path === '/profile') return json({ emailAddress: 'me@example.com', historyId: String(g.historyId) });
      if (path === '/history') {
        const startId = Number(call.url.searchParams.get('startHistoryId'));
        if (!(startId > g.expiredBelow)) return json({ error: { code: 404, message: 'Requested entity was not found.' } }, 404);
        const max = Number(call.url.searchParams.get('maxResults') ?? 100);
        const offset = Number(call.url.searchParams.get('pageToken') ?? 0);
        const entries = g.log.filter(([h]) => h > startId);
        const page = entries.slice(offset, offset + max);
        const next = offset + max < entries.length ? String(offset + max) : undefined;
        return json({
          history: page.map(([h, id]) => ({ id: String(h), messagesAdded: [{ message: { id, threadId: id, labelIds: g.mails.get(id)?.labels ?? ['INBOX'] } }] })),
          historyId: String(g.historyId),
          ...(next ? { nextPageToken: next } : {}),
        });
      }
      if (path === '/messages') {
        const q = call.url.searchParams.get('q') ?? '';
        g.queries.push(q);
        const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
        const senders = /from:\(([^)]*)\)/.exec(q)?.[1]?.split(' OR ') ?? [];
        const ids = [...g.mails.values()]
          .filter((m) => m.at > after && senders.some((s) => domainOf(m.from) === s || domainOf(m.from).endsWith(`.${s}`)))
          .sort((a, b) => b.at - a.at)
          .map((m) => ({ id: m.id, threadId: m.id }));
        const max = Number(call.url.searchParams.get('maxResults') ?? 100);
        const offset = Number(call.url.searchParams.get('pageToken') ?? 0);
        const next = offset + max < ids.length ? String(offset + max) : undefined;
        return json({ messages: ids.slice(offset, offset + max), resultSizeEstimate: ids.length, ...(next ? { nextPageToken: next } : {}) });
      }
      const m = /^\/messages\/([A-Za-z0-9]+)$/.exec(path);
      if (m) {
        const mail = g.mails.get(m[1]!);
        if (!mail) return json({ error: { code: 404 } }, 404);
        return json(messageJson(mail, call.url.searchParams.get('format')));
      }
      return json({ error: { code: 404 } }, 404);
    },
  };
  return g;
}

// ---- Calendar ----

export interface FakeEvent {
  id: string;
  status: string;
  body: Record<string, unknown>;
}

export interface FakeCalendar {
  /** `hidden`: hidden in the user's calendar list, so listed only with showHidden=true (as Google does). */
  calendars: Map<string, { summary: string; description?: string; hidden?: boolean; events: Map<string, FakeEvent> }>;
  /**
   * The scopes behind a bearer token (wired by `upstreamFetch` from the token fake). When set, the
   * fake enforces Google's rules: `calendarList.list` needs `calendar.calendarlist.readonly`, and
   * calendars and events need `calendar.app.created`.
   */
  scopesOf?: (auth: string | null) => string[] | undefined;
  created: number;
  calls: Call[];
  handle(call: Call): Response;
}

export function fakeCalendar(): FakeCalendar {
  const c: FakeCalendar = {
    calendars: new Map(),
    created: 0,
    calls: [],
    handle(call) {
      c.calls.push(call);
      const path = call.url.pathname.replace('/calendar/v3', '');
      const isList = path === '/users/me/calendarList';
      if (c.scopesOf) {
        const has = c.scopesOf(call.auth) ?? [];
        const need = isList ? CALENDARLIST_READONLY_SCOPE : GOOGLE_SCOPES.calendar;
        if (!has.includes(need)) return json({ error: { code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED' } }, 403);
      }
      // The list holds only the calendars this app created.
      if (isList && call.method === 'GET') {
        const showHidden = call.url.searchParams.get('showHidden') === 'true';
        const listed = [...c.calendars].filter(([, v]) => showHidden || !v.hidden);
        return json({ kind: 'calendar#calendarList', items: listed.map(([id, v]) => ({ id, summary: v.summary, description: v.description, accessRole: 'owner', ...(v.hidden ? { hidden: true } : {}) })) });
      }
      if (/^\/calendars\/[^/]+\/events$/.test(path) && call.method === 'GET') {
        const calendar = c.calendars.get(decodeURIComponent(path.split('/')[2]!));
        if (!calendar) return json({ error: { code: 404 } }, 404);
        const props = call.url.searchParams.getAll('privateExtendedProperty');
        const showDeleted = call.url.searchParams.get('showDeleted') === 'true';
        const all = [...calendar.events.values()].filter((e) => showDeleted || e.status !== 'cancelled');
        // Every privateExtendedProperty given must match (Google ANDs them).
        const items = all.filter((e) =>
          props.every((prop) => {
            const [k, v] = prop.split('=') as [string, string];
            return (e.body.extendedProperties as { private?: Record<string, string> } | undefined)?.private?.[k] === v;
          }),
        );
        // Two items a page, so paging is exercised.
        const from = Number(call.url.searchParams.get('pageToken') ?? 0);
        const page = items.slice(from, from + 2);
        return json({ items: page.map((e) => ({ id: e.id, status: e.status, ...e.body })), ...(from + 2 < items.length ? { nextPageToken: String(from + 2) } : {}) });
      }
      if (path === '/calendars' && call.method === 'POST') {
        const body = JSON.parse(call.body) as { summary: string; description?: string };
        const id = `cal${++c.created}xyz@group.calendar.google.com`;
        c.calendars.set(id, { summary: body.summary, description: body.description, events: new Map() });
        return json({ id, summary: body.summary });
      }
      const cal = /^\/calendars\/([^/]+)(?:\/events(?:\/([^/]+))?)?$/.exec(path);
      if (!cal) return json({ error: { code: 404 } }, 404);
      const calendar = c.calendars.get(decodeURIComponent(cal[1]!));
      if (!calendar) return json({ error: { code: 404 } }, 404);
      const isEvents = path.includes('/events');
      if (!isEvents) return call.method === 'GET' ? json({ id: cal[1], summary: calendar.summary }) : json({}, 405);
      const eventId = cal[2];
      if (!eventId && call.method === 'POST') {
        const body = JSON.parse(call.body) as Record<string, unknown>;
        const id = String(body.id);
        if (!/^[a-v0-9]{5,1024}$/.test(id)) return json({ error: { code: 400, message: 'Invalid resource id value.' } }, 400);
        // Google keeps deleted events (status cancelled): inserting their id again is a conflict.
        if (calendar.events.has(id)) return json({ error: { code: 409, message: 'The requested identifier already exists.' } }, 409);
        calendar.events.set(id, { id, status: 'confirmed', body });
        return json({ ...body, status: 'confirmed' });
      }
      if (!eventId) return json({}, 405);
      const ev = calendar.events.get(eventId);
      if (call.method === 'PUT') {
        if (!ev) return json({ error: { code: 404 } }, 404);
        const body = JSON.parse(call.body) as Record<string, unknown>;
        calendar.events.set(eventId, { id: eventId, status: String(body.status ?? 'confirmed'), body });
        return json(body);
      }
      if (call.method === 'DELETE') {
        if (!ev || ev.status === 'cancelled') return json({ error: { code: 410, message: 'Resource has been deleted' } }, 410);
        ev.status = 'cancelled';
        return new Response(null, { status: 204 });
      }
      return json({}, 405);
    },
  };
  return c;
}

/** The events of a fake calendar that are not cancelled, by id. */
export const liveEvents = (c: FakeCalendar, id?: string) => {
  const cal = id ? c.calendars.get(id) : [...c.calendars.values()].at(-1);
  return new Map([...(cal?.events ?? new Map<string, FakeEvent>()).values()].filter((e) => e.status !== 'cancelled').map((e) => [e.id, e]));
};

// ---- Stripe ----

export interface FakeStripe {
  txs: Array<Record<string, unknown>>;
  pageSize: number;
  calls: Call[];
  handle(call: Call): Response;
}

export function fakeStripe(): FakeStripe {
  const s: FakeStripe = {
    txs: [],
    pageSize: 100,
    calls: [],
    handle(call) {
      s.calls.push(call);
      if (call.url.pathname !== '/v1/balance_transactions') return json({ error: { message: 'Unrecognized request URL' } }, 404);
      const gte = Number(call.url.searchParams.get('created[gte]'));
      const lt = Number(call.url.searchParams.get('created[lt]'));
      const limit = Math.min(Number(call.url.searchParams.get('limit') ?? 10), s.pageSize);
      const after = call.url.searchParams.get('starting_after');
      // Newest first, as Stripe lists them.
      const all = s.txs.filter((t) => (t.created as number) >= gte && (t.created as number) < lt).sort((a, b) => (b.created as number) - (a.created as number));
      const from = after ? all.findIndex((t) => t.id === after) + 1 : 0;
      const page = all.slice(from, from + limit);
      return json({ object: 'list', data: page, has_more: from + limit < all.length, url: '/v1/balance_transactions' });
    },
  };
  return s;
}

let txSeq = 0;
export const tx = (iso: string, fee: number, currency = 'usd', extra: Record<string, unknown> = {}) => ({
  id: `txn_${(++txSeq).toString().padStart(6, '0')}abc`,
  object: 'balance_transaction',
  amount: 10_000,
  fee,
  currency,
  created: Math.floor(Date.parse(iso) / 1000),
  type: 'charge',
  ...extra,
});

// ---- one fetch for all of them ----

export interface Upstreams {
  token?: FakeToken;
  gmail?: FakeGmail;
  calendar?: FakeCalendar;
  stripe?: FakeStripe;
  /** Answer any call with this instead (for failure and leak tests). */
  override?: (call: Call) => Response | undefined;
}

export function upstreamFetch(u: Upstreams): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const call: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url,
      auth: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? init.body : init?.body ? Buffer.from(init.body as ArrayBuffer).toString('utf8') : '',
    };
    calls.push(call);
    const o = u.override?.(call);
    if (o) return o;
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token' && u.token) return u.token.handle(call);
    if (url.hostname === 'gmail.googleapis.com' && u.gmail) return u.gmail.handle(call);
    if (url.hostname === 'www.googleapis.com' && u.calendar) {
      // Scopes are enforced whenever the token fake is in play.
      const token = u.token;
      if (token && !u.calendar.scopesOf) u.calendar.scopesOf = (auth) => token.tokenScopes.get(String(auth).replace(/^Bearer /, ''))?.split(' ');
      return u.calendar.handle(call);
    }
    if (url.hostname === 'api.stripe.com' && u.stripe) return u.stripe.handle(call);
    return json({ error: 'no fake for this host' }, 404);
  }) as typeof fetch;
  return { fetch: f, calls };
}
