import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { base32hex, desiredEvents, parseCalendarConfig, renewalEventId } from '../src/connectors/calendar.js';
import { fakeCalendar, fakeToken, liveEvents, upstreamFetch, type FakeCalendar } from './helpers/fake-apis.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';
import { workspaceTagOf } from '../src/runtime/context.js';

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
let cal: FakeCalendar;

beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  cal = fakeCalendar();
  await seedVault(tmp.dir, 'ws_test', { 'calendar/client_id': 'client-1234.apps.googleusercontent.com', 'calendar/client_secret': 'GOCSPX-cal-secret-0001', 'calendar/refresh_token': '1//cal-refresh-token-0001' });
});
afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

async function open(clock: ManualClock) {
  const up = upstreamFetch({ token: fakeToken(), calendar: cal });
  return { ...(await openSidecar({ dataDir: tmp.dir, krnl, clock, connectors: { calendar: { config: { timeZone: 'UTC' } } }, egressFetch: up.fetch })), calls: up.calls };
}

const writes = (c: FakeCalendar) => c.calls.filter((x) => x.method !== 'GET').map((x) => `${x.method} ${x.url.pathname.replace(/^\/calendar\/v3\/calendars\/[^/]+/, '')}`);

describe('calendar event ids', () => {
  it('are Google-valid base32hex, deterministic per identity and day', () => {
    expect(base32hex(Buffer.from('f', 'utf8'))).toBe('co');
    expect(base32hex(Buffer.from('foobar', 'utf8'))).toBe('cpnmuoj1e8');
    const a = renewalEventId('sub:vercel', '2026-12-03');
    expect(a).toMatch(/^[a-v0-9]{32}$/);
    expect(renewalEventId('sub:vercel', '2026-12-03')).toBe(a);
    expect(renewalEventId('sub:vercel', '2026-12-04')).not.toBe(a);
    expect(renewalEventId('row:r1', '2026-12-03')).not.toBe(a);
  });

  it('cover active rows renewing from yesterday to the horizon only', () => {
    const cfg = parseCalendarConfig({ timeZone: 'UTC', horizonDays: 30 });
    const ev = desiredEvents(
      [
        { id: 'r1', Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03', Amount: 1700, Currency: 'INR', Billing: 'Monthly' },
        { id: 'r2', Name: 'Old', 'Renews on': '2026-11-01' },
        { id: 'r3', Name: 'Far', 'Renews on': '2027-06-01' },
        { id: 'r4', Name: 'Gone', 'Renews on': '2026-12-01', Status: 'Cancelled' },
        { id: 'r5', Name: 'Undated' },
        { id: 'r6', Name: 'Yesterday', 'Renews on': { start: '2026-11-19' } },
      ],
      '2026-11-20',
      cfg,
    );
    expect(ev.map((e) => e.body.summary)).toEqual(['Renewal: Yesterday', 'Renewal: Vercel']);
    expect(ev[1]!.body).toMatchObject({ start: { date: '2026-12-03' }, end: { date: '2026-12-04' }, transparency: 'transparent', reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 4320 }] } });
    expect(String(ev[1]!.body.description)).toContain('renews on 2026-12-03 for ₹1,700.00 (Monthly)');
  });
});

describe('calendar renewals stream', () => {
  it('creates one calendar, syncs idempotently, and follows moves and cancellations', async () => {
    const vercel = krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03', Amount: 20, Currency: 'USD' });
    const notion = krnl.seed('subscriptions', { Name: 'Notion', 'Renews on': '2026-11-25' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar, calls } = await open(clock);
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.created).toBe(1);
    const [calId] = [...cal.calendars.keys()];
    expect(cal.calendars.get(calId!)!.summary).toBe('KRNL Renewals');
    const vId = renewalEventId('sub:vercel', '2026-12-03');
    const nId = renewalEventId(`row:${notion.id}`, '2026-11-25');
    expect([...liveEvents(cal).keys()].sort()).toEqual([vId, nId].sort());
    expect(writes(cal)).toEqual(['POST /calendar/v3/calendars', 'POST /events', 'POST /events']);
    expect(calls.filter((c) => c.url.hostname === 'www.googleapis.com').every((c) => c.auth === 'Bearer ya29.fake-access-token-1')).toBe(true);

    // Nothing changed: no writes at all.
    cal.calls.length = 0;
    clock.advance(6 * 3600_000);
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(writes(cal)).toEqual([]);
    expect(cal.created).toBe(1);

    // The renewal moves and its amount changes; the other is cancelled.
    vercel.values['Renews on'] = '2026-12-10';
    notion.values.Status = 'Cancelled';
    cal.calls.length = 0;
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    const moved = renewalEventId('sub:vercel', '2026-12-10');
    expect([...liveEvents(cal).keys()]).toEqual([moved]);
    expect(writes(cal).sort()).toEqual([`DELETE /events/${vId}`, `DELETE /events/${nId}`, 'POST /events'].sort());

    // Strictly one way: the connector never wrote a KRNL OS row.
    expect(krnl.calls.filter((c) => c.action === 'db_rows_add')).toEqual([]);
    expect(sidecar.state.getCursor('calendar', 'renewals', 'default')).toEqual({ calendarId: calId, events: { [moved]: expect.stringMatching(/^[0-9a-f]{16}$/) }, lastReconciledAt: '2026-11-20T06:00:00.000Z' });
    await sidecar.close();
  });

  it('recreates a deleted calendar, and updates (PUT) an event that already exists (409)', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar } = await open(clock);
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    // Someone deletes the calendar.
    cal.calendars.clear();
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.created).toBe(2);
    expect(liveEvents(cal).size).toBe(1);

    // The cursor is lost (state.db deleted): the event exists already and is updated, not duplicated.
    const calId = [...cal.calendars.keys()][0]!;
    sidecar.state.putCursor('calendar', 'renewals', 'default', { calendarId: calId, events: {} }, clock.now());
    cal.calls.length = 0;
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    // Reconciling lists it first, so it is a plain update.
    expect(writes(cal)).toEqual([`PUT /events/${renewalEventId('sub:vercel', '2026-12-03')}`]);
    expect(liveEvents(cal).size).toBe(1);
    // Without a reconcile due, a forgotten event still ends up updated (POST answers 409, then PUT).
    sidecar.state.putCursor('calendar', 'renewals', 'default', { calendarId: calId, events: {}, lastReconciledAt: clock.now().toISOString() }, clock.now());
    cal.calls.length = 0;
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(writes(cal)).toEqual(['POST /events', `PUT /events/${renewalEventId('sub:vercel', '2026-12-03')}`]);
    expect(liveEvents(cal).size).toBe(1);
    await sidecar.close();
  });

  it('checkpoints the calendar and new event ids before writing, so a failed run leaves no orphans', async () => {
    krnl.seed('subscriptions', { Name: 'A', 'Sync key': 'sub:a', 'Renews on': '2026-12-01' });
    krnl.seed('subscriptions', { Name: 'B', 'Sync key': 'sub:b', 'Renews on': '2026-12-02' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar } = await open(clock);
    const handle = cal.handle;
    let posts = 0;
    cal.handle = (call) => (call.method === 'POST' && call.url.pathname.endsWith('/events') && ++posts === 2 ? new Response('{"error":"backend"}', { status: 400 }) : handle(call));
    const r = await sidecar.runStream('calendar', 'renewals');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Google Calendar event write answered 400');
    const noted = sidecar.state.getCursor<{ calendarId: string; events: Record<string, string> }>('calendar', 'renewals', 'default')!;
    expect(Object.keys(noted.events).sort()).toEqual([renewalEventId('sub:a', '2026-12-01'), renewalEventId('sub:b', '2026-12-02')].sort());
    expect(Object.values(noted.events)).toEqual(['', '']);

    // Row A is removed before the retry: its event (created by the failed run) is still cleaned up.
    krnl.rows('subscriptions').splice(0, 1);
    cal.handle = handle;
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.created).toBe(1);
    expect([...liveEvents(cal).keys()]).toEqual([renewalEventId('sub:b', '2026-12-02')]);
    await sidecar.close();
  });

  it('Round 1 #7: a create whose response was lost adopts the calendar it made — one calendar, not two', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar } = await open(clock);
    const handle = cal.handle;
    // Google creates the calendar, but the answer never arrives.
    cal.handle = (call) => {
      const res = handle(call);
      return call.method === 'POST' && call.url.pathname === '/calendar/v3/calendars' ? new Response('{"error":"lost"}', { status: 503 }) : res;
    };
    const r = await sidecar.runStream('calendar', 'renewals');
    expect(r.ok).toBe(false);
    expect(cal.created).toBe(1);
    // The intent was durable before the POST.
    expect(sidecar.state.getCursor('calendar', 'renewals', 'default')).toMatchObject({ creatingCalendar: { summary: 'KRNL Renewals', startedAt: '2026-11-20T06:00:00.000Z' } });
    cal.handle = handle;
    clock.advance(3600_000);
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.created).toBe(1);
    expect(cal.calendars.size).toBe(1);
    expect(liveEvents(cal).size).toBe(1);
    const cursor = sidecar.state.getCursor<Record<string, unknown>>('calendar', 'renewals', 'default')!;
    expect(cursor.calendarId).toBe([...cal.calendars.keys()][0]);
    expect(cursor.creatingCalendar).toBeUndefined();
    await sidecar.close();
  });

  it('Round 1 #7: an event deleted in Calendar is recreated on the daily reconcile, though its content never changed', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const { sidecar } = await open(clock);
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    const id = renewalEventId('sub:vercel', '2026-12-03');
    const calendar = [...cal.calendars.values()][0]!;
    // Someone deletes the event in Google Calendar, and adds an app-tagged stray (an orphan).
    calendar.events.get(id)!.status = 'cancelled';
    const stray = renewalEventId('sub:gone', '2026-12-05');
    calendar.events.set(stray, { id: stray, status: 'confirmed', body: { id: stray, extendedProperties: { private: { krnlSource: 'krnl-renewals', krnlWorkspace: workspaceTagOf('ws_test') } } } });
    // Within the day nothing is listed, so nothing is noticed.
    clock.advance(6 * 3600_000);
    cal.calls.length = 0;
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(writes(cal)).toEqual([]);
    // A day after the last reconcile: listed, the deleted one recreated, the orphan removed.
    clock.advance(18 * 3600_000);
    cal.calls.length = 0;
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.calls.some((c) => c.method === 'GET' && c.url.searchParams.get('privateExtendedProperty') === 'krnlSource=krnl-renewals')).toBe(true);
    expect(writes(cal).sort()).toEqual([`DELETE /events/${stray}`, `PUT /events/${id}`].sort());
    expect([...liveEvents(cal).keys()]).toEqual([id]);
    expect(sidecar.state.getCursor<Record<string, unknown>>('calendar', 'renewals', 'default')!.lastReconciledAt).toBe(clock.now().toISOString());
    await sidecar.close();
  });

  it('Round 1 #14: with explicit targets, never writes to KRNL OS — no rows, no template, no post', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03', Amount: 20, Currency: 'USD' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const up = upstreamFetch({ token: fakeToken(), calendar: cal });
    const { sidecar } = await openSidecar({
      dataDir: tmp.dir,
      krnl,
      clock,
      connectors: { calendar: { config: { timeZone: 'UTC' } } },
      egressFetch: up.fetch,
      config: { targets: { expenses: 'db_expenses', metered: 'db_metered', subscriptions: 'db_subscriptions' } },
    });
    const before = { ...krnl.rows('subscriptions')[0]!.values };
    for (let i = 0; i < 3; i++) {
      expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
      clock.advance(25 * 3600_000);
    }
    krnl.rows('subscriptions')[0]!.values['Renews on'] = '2026-12-20';
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    const actions = new Set(krnl.calls.map((c) => c.action));
    for (const a of ['db_rows_add', 'db_rows_update', 'template_install', 'post']) expect(actions.has(a), a).toBe(false);
    expect(krnl.messages).toEqual([]);
    expect([...actions].every((a) => a === 'db_query' || a === 'db_schema' || a === 'checkin')).toBe(true);
    expect({ ...krnl.rows('subscriptions')[0]!.values, 'Renews on': before['Renews on'] }).toEqual(before);
    expect(krnl.rows('expenses')).toEqual([]);
    expect(krnl.rows('metered')).toEqual([]);
    await sidecar.close();
  });
});
