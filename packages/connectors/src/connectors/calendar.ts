// Google Calendar: subscription renewals from Fixed Subscriptions as all-day events in a calendar
// of their own ("KRNL Renewals"), one way — KRNL OS → Calendar, never back. The scope is
// `calendar.app.created`, so the connector can only see and touch calendars it made itself.
//
// - The calendar is created once and its id kept in the cursor (checkpointed the moment it exists,
//   so a failed run never leaves an orphan to be duplicated). If it was deleted (404/410), it is made
//   again and every event with it.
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
import { GOOGLE_SCOPES, GOOGLE_SECRETS, GOOGLE_TOKEN_HOST, GoogleTokenSource, googleFetch, jsonOf, type TokenRequest } from '../runtime/google-oauth.js';
import { isCancelled } from './gmail.js';
import { discardBody, money, num, obj, text } from './util.js';

export const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
export const CALENDAR_SCOPE = GOOGLE_SCOPES.calendar;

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
}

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
export function desiredEvents(rows: readonly Row[], today: string, cfg: CalendarConfig): RenewalEvent[] {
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
      extendedProperties: { private: { krnlSource: 'krnl-renewals' } },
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

async function ensureCalendar(ctx: Ctx, tokens: GoogleTokenSource, req: TokenRequest, prior: CalendarCursor): Promise<CalendarCursor> {
  if (prior.calendarId && CAL_ID.test(prior.calendarId)) {
    const res = await call(ctx, tokens, req, 'GET', `/calendars/${encodeURIComponent(prior.calendarId)}`);
    if (res.ok) {
      await discardBody(res);
      return { calendarId: prior.calendarId, events: { ...(prior.events ?? {}) } };
    }
    if (res.status !== 404 && res.status !== 410) return fail(res, 'calendar lookup');
    await discardBody(res);
    ctx.log('The renewals calendar is gone: creating it again');
  }
  const res = await call(ctx, tokens, req, 'POST', '/calendars', {
    summary: ctx.config.calendarName,
    description: 'Subscription renewals from KRNL OS, synced one way.',
    timeZone: ctx.config.timeZone,
  });
  if (!res.ok) return fail(res, 'calendar creation');
  const created = (await jsonOf(res, 'Google Calendar calendar creation')) as { id?: unknown } | null;
  const id = created && typeof created.id === 'string' && CAL_ID.test(created.id) ? created.id : null;
  if (!id) throw new Error('Google Calendar created a calendar without a usable id');
  const next: CalendarCursor = { calendarId: id, events: {} };
  // Durable now: whatever happens next, this calendar is never created twice.
  await ctx.cursor.checkpoint(next);
  return next;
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
  const req: TokenRequest = { connector: 'calendar', scopes: [CALENDAR_SCOPE], useClientSecret: cfg.useClientSecret };
  const prior = (await ctx.cursor.get<CalendarCursor>()) ?? {};
  const cal = await ensureCalendar(ctx, tokens, req, prior);
  const calendarId = cal.calendarId!;
  const events: Record<string, string> = {};
  for (const [id, h] of Object.entries(cal.events ?? {})) if (EVENT_ID.test(id) && typeof h === 'string') events[id] = h;

  const today = dayIn(ctx.now, cfg.timeZone);
  let desired = desiredEvents(await ctx.query('subscriptions'), today, cfg);
  if (desired.length > cfg.maxEvents) {
    ctx.log('More renewals than maxEvents: the furthest ones are left out', { renewals: desired.length, maxEvents: cfg.maxEvents });
    desired = desired.slice(0, cfg.maxEvents);
  }

  // Write-ahead: every id about to be created is noted durably first.
  const fresh = desired.filter((e) => !(e.id in events));
  if (fresh.length) {
    for (const e of fresh) events[e.id] = '';
    await ctx.cursor.checkpoint({ calendarId, events });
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
  ctx.cursor.set<CalendarCursor>({ calendarId, events });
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
