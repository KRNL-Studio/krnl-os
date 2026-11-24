// Google Calendar: subscription renewals from Fixed Subscriptions as all-day events in a calendar
// of their own ("KRNL Renewals"), one way — KRNL OS → Calendar, never back. The scopes are exactly
// `calendar.app.created` (it can only touch calendars it made itself) and
// `calendar.calendarlist.readonly` (to find a calendar whose create response was lost).
// - Workspaces sharing one Google account never touch each other's calendar: the calendar's
//   description carries `krnl-workspace:<tag>` and every event `krnlWorkspace=<tag>` (a hash of the
//   workspace id). Only a calendar with this workspace's tag is adopted, and only this workspace's
//   events are listed and reconciled.
//
// - Calendar never writes to KRNL OS: it only reads Fixed Subscriptions (`db_query`), and makes no
//   row, template or post writes of its own (check-ins and health alerts are the sidecar's standard
//   channel, as for every connector).
// - The calendar is created once and its id kept in the cursor. The intent to create is
//   checkpointed before `POST /calendars`, and the id the moment it exists; and before creating, the
//   app's own calendars (`calendarList`; the scope shows only those) are searched for one with this
//   name, which is adopted — so a create whose response was lost never makes a second calendar. If
//   it was deleted (404/410), it is made again and every event with it.
// - Every 24h (and after adopting or creating a calendar) the app's events are listed and
//   reconciled: an event deleted in Calendar is recreated even though its content did not change,
//   and an app event the cursor does not know (and no renewal wants) is removed.
// - Event ids are deterministic: base32hex (`[a-v0-9]`, 32 characters) of SHA-256 over the row's
//   identity (its Sync key, else its row id) and the renewal day. A renewal that moves is a new
//   event; the old one is deleted. So is the event of a row cancelled or removed.
// - Writes are create-or-update: PUT a known event (POST if it has gone), POST a new one (PUT if it
//   already exists, 409). Each event's content hash is kept, so an unchanged renewal is not
//   rewritten every run. New ids are checkpointed before they are created (write-ahead), so an event
//   created by a run that then failed is still cleaned up later.

import { createHash } from 'node:crypto';
import { defineConnector, type Connector, type Row, type SyncContext } from '../sdk.js';
import { addDays, dayIn, dayOfCell, daysBetween } from '../runtime/dates.js';
import { GOOGLE_CONNECTOR_SCOPES, GOOGLE_SECRETS, GOOGLE_TOKEN_HOST, GoogleTokenSource, googleFetch, jsonOf, type TokenRequest } from '../runtime/google-oauth.js';
import { isCancelled } from './gmail.js';
import { discardBody, money, num, obj, text } from './util.js';

export const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
/** The exact scopes Calendar asks for and accepts. */
export const CALENDAR_SCOPES = GOOGLE_CONNECTOR_SCOPES.calendar;
const TAG = /^[0-9a-f]{16}$/;
/** The marker in the calendar's description that says which workspace it belongs to. */
export const workspaceMarker = (tag: string) => `krnl-workspace:${tag}`;

export interface CalendarConfig {
  calendarName: string;
  /** The zone renewal days are read in, and the calendar's own. */
  timeZone: string;
  /** Renewals further ahead than this are left out. */
  horizonDays: number;
  /** A popup this many days before each renewal (0 for none). */
  reminderDays: number;
  /** Most events kept in the calendar. */
  maxEvents: number;
  useClientSecret: boolean;
}

export interface CalendarCursor {
  calendarId?: string;
  /** Event id → content hash of what was written ('' when a write may have happened but was not confirmed). */
  events?: Record<string, string>;
  /** Set (durably) just before `POST /calendars`, cleared once the new id is stored. */
  creatingCalendar?: { summary: string; startedAt: string };
  /** When the calendar's events were last listed and reconciled. */
  lastReconciledAt?: string;
}

/** How often the events in Calendar are listed and checked against the cursor. */
export const RECONCILE_EVERY_MS = 24 * 3600_000;
const LIST_PAGES = 20;
const APP_PROPERTY = 'krnlSource=krnl-renewals';

const CAL_ID = /^[A-Za-z0-9._@-]{1,255}$/;
const EVENT_ID = /^[a-v0-9]{5,1024}$/;

export function parseCalendarConfig(input: unknown): CalendarConfig {
  const o = obj(input, 'calendar config');
  const name = o.calendarName ?? 'KRNL Renewals';
  if (typeof name !== 'string' || !name.trim() || name.length > 100) throw new Error('calendar: calendarName must be 1 to 100 characters');
  const timeZone = typeof o.timeZone === 'string' ? o.timeZone : 'Asia/Kolkata';
  try {
    dayIn(new Date(0), timeZone);
  } catch {
    throw new Error('calendar: timeZone is not a known time zone');
  }
  const whole = (v: unknown, d: number, min: number, max: number, what: string) => {
    if (v === undefined) return d;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`calendar: ${what} must be a whole number from ${min} to ${max}`);
    return v;
  };
  if (o.useClientSecret !== undefined && typeof o.useClientSecret !== 'boolean') throw new Error('calendar: useClientSecret must be true or false');
  return {
    calendarName: name.trim(),
    timeZone,
    horizonDays: whole(o.horizonDays, 400, 1, 1000, 'horizonDays'),
    reminderDays: whole(o.reminderDays, 3, 0, 28, 'reminderDays'),
    maxEvents: whole(o.maxEvents, 500, 1, 2000, 'maxEvents'),
    useClientSecret: o.useClientSecret !== false,
  };
}

const BASE32HEX = '0123456789abcdefghijklmnopqrstuv';

/** RFC 4648 base32hex, lower case, without padding. */
export function base32hex(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32HEX[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32HEX[(value << (5 - bits)) & 31];
  return out;
}

/** The row's stable identity: its Sync key, else its row id. */
export const rowIdentity = (r: Row) => text(r['Sync key']).trim() || `row:${r.id}`;

/** A Google-valid event id (`[a-v0-9]{32}`) for a row's renewal on `day`. */
export function renewalEventId(identity: string, day: string): string {
  return base32hex(createHash('sha256').update(`krnl-renewal\0${identity}\0${day}`, 'utf8').digest().subarray(0, 20));
}

export interface RenewalEvent {
  id: string;
  hash: string;
  body: Record<string, unknown>;
}

const clean = (s: string, n: number) => s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** The events Fixed Subscriptions asks for on `today`: active rows renewing from yesterday to the horizon. */
export function desiredEvents(rows: readonly Row[], today: string, cfg: CalendarConfig, workspaceTag = ''): RenewalEvent[] {
  const out = new Map<string, RenewalEvent>();
  for (const r of rows) {
    if (isCancelled(r)) continue;
    const on = dayOfCell(r['Renews on'] ?? r['Renewal date'] ?? r.Renews, cfg.timeZone);
    if (!on) continue;
    const ahead = daysBetween(today, on);
    if (ahead < -1 || ahead > cfg.horizonDays) continue;
    const name = clean(text(r.Name), 120) || 'Subscription';
    const amount = num(r.Amount);
    const currency = clean(text(r.Currency), 3).toUpperCase() || 'INR';
    const cost = amount !== null ? ` for ${money(amount, currency)}` : '';
    const cycle = clean(text(r.Billing ?? r.Cycle ?? r.Interval), 20);
    const id = renewalEventId(rowIdentity(r), on);
    const body: Record<string, unknown> = {
      id,
      summary: `Renewal: ${name}`,
      description: `${name} renews on ${on}${cost}${cycle ? ` (${cycle})` : ''}.\n\nSynced one way from KRNL OS: change it in Fixed Subscriptions, not here.`,
      start: { date: on },
      end: { date: addDays(on, 1) },
      transparency: 'transparent',
      status: 'confirmed',
      reminders: cfg.reminderDays > 0 ? { useDefault: false, overrides: [{ method: 'popup', minutes: cfg.reminderDays * 1440 }] } : { useDefault: false, overrides: [] },
      extendedProperties: { private: { krnlSource: 'krnl-renewals', ...(workspaceTag ? { krnlWorkspace: workspaceTag } : {}) } },
    };
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 16);
    out.set(id, { id, hash, body });
  }
  return [...out.values()].sort((a, b) => String((a.body.start as { date: string }).date).localeCompare(String((b.body.start as { date: string }).date)) || a.id.localeCompare(b.id));
}

type Ctx = SyncContext<CalendarConfig>;

async function call(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, method: string, path: string, body?: unknown): Promise<Response> {
  return googleFetch(ctx, tokens, req, `${CALENDAR_API}${path}`, { method, body });
}

async function fail(res: Response, what: string): Promise<never> {
  // The status only: an upstream error body is the upstream's to fill.
  await discardBody(res);
  const hint = res.status === 401 ? ' (run `krnl-connectors oauth google --scopes calendar` again)' : res.status === 403 ? ' (check that the Calendar API is enabled and calendar.app.created was granted)' : '';
  throw new Error(`Google Calendar ${what} answered ${res.status}${hint}`);
}

/** Pages of a Google list (`items`, `nextPageToken`), at most LIST_PAGES; more fails the run. */
async function listAll(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, path: string, params: Array<[string, string]>, what: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < LIST_PAGES; page++) {
    const q = new URLSearchParams(params);
    if (pageToken) q.set('pageToken', pageToken);
    const res = await call(ctx, tokens, req, 'GET', `${path}?${q}`);
    if (!res.ok) return fail(res, what);
    const body = (await jsonOf(res, `Google Calendar ${what}`)) as { items?: unknown; nextPageToken?: unknown } | null;
    if (!body || typeof body !== 'object' || (body.items !== undefined && !Array.isArray(body.items))) throw new Error(`Google Calendar ${what} had no list`);
    for (const it of (body.items as unknown[] | undefined) ?? []) if (it && typeof it === 'object') out.push(it as Record<string, unknown>);
    if (typeof body.nextPageToken !== 'string' || !body.nextPageToken) return out;
    if (body.nextPageToken.length > 2048 || body.nextPageToken === pageToken) throw new Error(`Google Calendar ${what} paged without advancing`);
    pageToken = body.nextPageToken;
  }
  throw new Error(`Google Calendar ${what} ran past ${LIST_PAGES} pages`);
}

/**
 * A calendar THIS workspace created with this name, if there is one: its description must carry
 * this workspace's marker, so a calendar another workspace (on the same Google account) made is
 * never adopted, even with the same name.
 */
async function findOwnCalendar(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, summary: string): Promise<string | null> {
  const marker = workspaceMarker(ctx.workspaceTag);
  const items = await listAll(ctx, tokens, req, '/users/me/calendarList', [['maxResults', '250'], ['minAccessRole', 'owner'], ['showHidden', 'true']], 'calendar list');
  const ids = items
    .filter((c) => c.summary === summary && typeof c.description === 'string' && c.description.split(/\s+/).includes(marker))
    .filter((c) => c.deleted !== true && typeof c.id === 'string' && CAL_ID.test(c.id))
    .map((c) => c.id as string)
    .sort();
  if (ids.length > 1) ctx.log('Found more than one renewals calendar; using one of them', { calendars: ids.length });
  return ids[0] ?? null;
}

async function ensureCalendar(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, prior: CalendarCursor): Promise<CalendarCursor & { fresh?: boolean }> {
  if (prior.calendarId && CAL_ID.test(prior.calendarId)) {
    const res = await call(ctx, tokens, req, 'GET', `/calendars/${encodeURIComponent(prior.calendarId)}`);
    if (res.ok) {
      await discardBody(res);
      return { calendarId: prior.calendarId, events: { ...(prior.events ?? {}) }, lastReconciledAt: prior.lastReconciledAt };
    }
    if (res.status !== 404 && res.status !== 410) return fail(res, 'calendar lookup');
    await discardBody(res);
    ctx.log('The renewals calendar is gone: creating it again');
  }
  // A create that may have happened (its response lost, or the run died) left a calendar behind:
  // adopt it rather than make another. The list holds only calendars this app created.
  const existing = await findOwnCalendar(ctx, tokens, req, ctx.config.calendarName);
  if (existing && existing !== prior.calendarId) {
    if (prior.creatingCalendar) ctx.log('Adopted the renewals calendar an earlier run created');
    const adopted: CalendarCursor = { calendarId: existing, events: {} };
    await ctx.cursor.checkpoint(adopted);
    return { ...adopted, fresh: true };
  }
  // Durable intent first: a lost response is then recognized on the next run.
  await ctx.cursor.checkpoint<CalendarCursor>({ events: { ...(prior.events ?? {}) }, creatingCalendar: { summary: ctx.config.calendarName, startedAt: ctx.now.toISOString() } });
  const res = await call(ctx, tokens, req, 'POST', '/calendars', {
    summary: ctx.config.calendarName,
    description: `Subscription renewals from KRNL OS, synced one way.\n\n${workspaceMarker(ctx.workspaceTag)}`,
    timeZone: ctx.config.timeZone,
  });
  if (!res.ok) return fail(res, 'calendar creation');
  const created = (await jsonOf(res, 'Google Calendar calendar creation')) as { id?: unknown } | null;
  const id = created && typeof created.id === 'string' && CAL_ID.test(created.id) ? created.id : null;
  if (!id) throw new Error('Google Calendar created a calendar without a usable id');
  const next: CalendarCursor = { calendarId: id, events: {} };
  // Durable now: whatever happens next, this calendar is never created twice.
  await ctx.cursor.checkpoint(next);
  return { ...next, fresh: true };
}

/**
 * Lists the app's events in the calendar and squares the cursor with them: an event the cursor
 * holds but Calendar no longer shows (deleted there) is marked unconfirmed, so it is written again
 * even if its content did not change; a live app event the cursor does not know is adopted (so it
 * is updated, or deleted when no renewal wants it).
 */
async function reconcile(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, calendarId: string, events: Record<string, string>): Promise<{ missing: number; adopted: number }> {
  const items = await listAll(
    ctx,
    tokens,
    req,
    `/calendars/${encodeURIComponent(calendarId)}/events`,
    // Only this workspace's events: another workspace's never count as orphans here.
    [
      ['privateExtendedProperty', APP_PROPERTY],
      ['privateExtendedProperty', `krnlWorkspace=${ctx.workspaceTag}`],
      ['showDeleted', 'false'],
      ['maxResults', '2500'],
    ],
    'event list',
  );
  const live = new Set(items.filter((e) => e.status !== 'cancelled' && typeof e.id === 'string' && EVENT_ID.test(e.id)).map((e) => e.id as string));
  let missing = 0;
  let adopted = 0;
  for (const id of Object.keys(events)) {
    if (!live.has(id) && events[id] !== '') {
      events[id] = '';
      missing++;
    }
  }
  for (const id of live) {
    if (!(id in events)) {
      events[id] = '';
      adopted++;
    }
  }
  return { missing, adopted };
}

async function upsertEvent(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, calendarId: string, ev: RenewalEvent, known: boolean): Promise<void> {
  const base = `/calendars/${encodeURIComponent(calendarId)}/events`;
  const put = () => call(ctx, tokens, req, 'PUT', `${base}/${ev.id}`, ev.body);
  const post = () => call(ctx, tokens, req, 'POST', base, ev.body);
  let res = known ? await put() : await post();
  if (known && (res.status === 404 || res.status === 410)) {
    await discardBody(res);
    res = await post();
  } else if (!known && res.status === 409) {
    // It exists already (a cursor lost, or a run that failed after creating it): update it instead.
    await discardBody(res);
    res = await put();
  }
  if (!res.ok) return fail(res, 'event write');
  await discardBody(res);
}

async function deleteEvent(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, calendarId: string, id: string): Promise<void> {
  const res = await call(ctx, tokens, req, 'DELETE', `/calendars/${encodeURIComponent(calendarId)}/events/${id}`);
  if (res.ok || res.status === 404 || res.status === 410) return void (await discardBody(res));
  return fail(res, 'event delete');
}

async function syncRenewals(ctx: Ctx, tokens: GoogleTokenSource): Promise<void> {
  const cfg = ctx.config;
  if (!TAG.test(ctx.workspaceTag)) throw new Error('calendar: the workspace tag is missing');
  const req: TokenRequest = { connector: 'calendar', scopes: CALENDAR_SCOPES, useClientSecret: cfg.useClientSecret };
  const prior = (await ctx.cursor.get<CalendarCursor>()) ?? {};
  const cal = await ensureCalendar(ctx, tokens, req, prior);
  const calendarId = cal.calendarId!;
  const events: Record<string, string> = {};
  for (const [id, h] of Object.entries(cal.events ?? {})) if (EVENT_ID.test(id) && typeof h === 'string') events[id] = h;
  const last = cal.lastReconciledAt ? Date.parse(cal.lastReconciledAt) : NaN;
  let lastReconciledAt = cal.lastReconciledAt;
  if (cal.fresh || !Number.isFinite(last) || ctx.now.getTime() - last >= RECONCILE_EVERY_MS || last > ctx.now.getTime()) {
    const r = await reconcile(ctx, tokens, req, calendarId, events);
    lastReconciledAt = ctx.now.toISOString();
    if (r.missing || r.adopted) ctx.log('Reconciled the renewals calendar', r);
  }

  const today = dayIn(ctx.now, cfg.timeZone);
  let desired = desiredEvents(await ctx.query('subscriptions'), today, cfg, ctx.workspaceTag);
  if (desired.length > cfg.maxEvents) {
    ctx.log('More renewals than maxEvents: the furthest ones are left out', { renewals: desired.length, maxEvents: cfg.maxEvents });
    desired = desired.slice(0, cfg.maxEvents);
  }

  // Write-ahead: every id about to be created is noted durably first.
  const fresh = desired.filter((e) => !(e.id in events));
  if (fresh.length) {
    for (const e of fresh) events[e.id] = '';
    await ctx.cursor.checkpoint<CalendarCursor>({ calendarId, events, ...(lastReconciledAt ? { lastReconciledAt } : {}) });
    for (const e of fresh) delete events[e.id];
  }
  let written = 0;
  for (const e of desired) {
    if (events[e.id] === e.hash) continue;
    await upsertEvent(ctx, tokens, req, calendarId, e, e.id in events);
    events[e.id] = e.hash;
    written++;
  }
  const want = new Set(desired.map((e) => e.id));
  let deleted = 0;
  for (const id of Object.keys(events)) {
    if (want.has(id)) continue;
    await deleteEvent(ctx, tokens, req, calendarId, id);
    delete events[id];
    deleted++;
  }
  ctx.cursor.set<CalendarCursor>({ calendarId, events, ...(lastReconciledAt ? { lastReconciledAt } : {}) });
  ctx.log('Synced renewals to Google Calendar', { events: desired.length, written, deleted });
}

export function createCalendarConnector(opts: { tokens?: GoogleTokenSource } = {}): Connector<CalendarConfig> {
  const tokens = opts.tokens ?? new GoogleTokenSource();
  return defineConnector<CalendarConfig>({
    id: 'calendar',
    secrets: GOOGLE_SECRETS,
    hosts: ['www.googleapis.com', GOOGLE_TOKEN_HOST],
    config: parseCalendarConfig,
    streams: {
      renewals: {
        every: '6h',
        onWake: true,
        sync: (ctx) => syncRenewals(ctx, tokens),
      },
    },
  });
}

export const calendarConnector = createCalendarConnector();
