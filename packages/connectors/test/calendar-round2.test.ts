// Round 2 #1: Calendar's exact scope pair (calendar.app.created + calendar.calendarlist.readonly),
// enforced by the fake as Google does, and isolation between workspaces sharing one Google account.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CALENDAR_SCOPES, renewalEventId, workspaceMarker } from '../src/connectors/calendar.js';
import { workspaceTagOf } from '../src/runtime/context.js';
import { CALENDARLIST_READONLY_SCOPE, GOOGLE_SCOPES } from '../src/runtime/google-oauth.js';
import { fakeCalendar, fakeToken, liveEvents, upstreamFetch, type FakeCalendar } from './helpers/fake-apis.js';
import { startMockKrnl, type MockKrnl } from './helpers/mock-krnl.js';
import { ManualClock, openSidecar, seedVault, tempDir } from './helpers/setup.js';

const CREDS = { 'calendar/client_id': 'client-1234.apps.googleusercontent.com', 'calendar/client_secret': 'GOCSPX-cal-secret-0001', 'calendar/refresh_token': '1//cal-refresh-token-0001' };

let tmp: ReturnType<typeof tempDir>;
let krnl: MockKrnl;
let cal: FakeCalendar;
beforeEach(async () => {
  tmp = tempDir();
  krnl = await startMockKrnl();
  cal = fakeCalendar();
  for (const ws of ['ws_a', 'ws_b', 'ws_test']) await seedVault(tmp.dir, ws, CREDS);
});
afterEach(async () => {
  await krnl.close();
  tmp.cleanup();
});

const call = (method: string, path: string, auth: string | null, body = '') => ({ method, url: new URL(`https://www.googleapis.com/calendar/v3${path}`), auth, body });

describe('Calendar scopes', () => {
  it('asks for exactly calendar.app.created and calendar.calendarlist.readonly', () => {
    expect([...CALENDAR_SCOPES]).toEqual([GOOGLE_SCOPES.calendar, CALENDARLIST_READONLY_SCOPE]);
  });

  it('the fake enforces calendarlist.readonly on calendarList.list and app.created on calendars and events', () => {
    const scopes: Record<string, string[]> = { 'Bearer app': [GOOGLE_SCOPES.calendar], 'Bearer list': [CALENDARLIST_READONLY_SCOPE], 'Bearer both': [...CALENDAR_SCOPES] };
    cal.scopesOf = (auth) => scopes[String(auth)];
    expect(cal.handle(call('GET', '/users/me/calendarList', 'Bearer app')).status).toBe(403);
    expect(cal.handle(call('GET', '/users/me/calendarList', 'Bearer list')).status).toBe(200);
    expect(cal.handle(call('POST', '/calendars', 'Bearer list', '{"summary":"x"}')).status).toBe(403);
    expect(cal.handle(call('POST', '/calendars', 'Bearer app', '{"summary":"x"}')).status).toBe(200);
    const id = [...cal.calendars.keys()][0]!;
    expect(cal.handle(call('POST', `/calendars/${id}/events`, 'Bearer list', '{"id":"abcde12345"}')).status).toBe(403);
    expect(cal.handle(call('POST', `/calendars/${id}/events`, 'Bearer both', '{"id":"abcde12345"}')).status).toBe(200);
    expect(cal.handle(call('GET', '/users/me/calendarList', null)).status).toBe(403);
  });

  it('end to end: a token with app.created alone fails closed (never reaching Calendar); the exact pair works', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const token = fakeToken();
    token.scopeOf = () => GOOGLE_SCOPES.calendar;
    const up = upstreamFetch({ token, calendar: cal });
    const { sidecar } = await openSidecar({ dataDir: tmp.dir, krnl, clock: new ManualClock('2026-11-20T06:00:00Z'), connectors: { calendar: { config: { timeZone: 'UTC' } } }, egressFetch: up.fetch });
    const r = await sidecar.runStream('calendar', 'renewals');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('did not grant every scope');
    expect(cal.calls).toEqual([]);
    token.scopeOf = () => CALENDAR_SCOPES.join(' ');
    expect((await sidecar.runStream('calendar', 'renewals')).ok).toBe(true);
    // The recovery list call was made with a token that carries calendarlist.readonly, and passed.
    expect(cal.calls.some((c) => c.url.pathname.endsWith('/users/me/calendarList'))).toBe(true);
    expect(cal.created).toBe(1);
    await sidecar.close();
  });
});

describe('two workspaces on one Google account', () => {
  async function workspace(ws: string, clock: ManualClock) {
    const up = upstreamFetch({ token: fakeToken(), calendar: cal });
    return (await openSidecar({ dataDir: tmp.dir, workspaceId: ws, krnl, clock, connectors: { calendar: { config: { timeZone: 'UTC' } } }, egressFetch: up.fetch })).sidecar;
  }

  it('each creates, adopts and reconciles only its own calendar and events', async () => {
    krnl.seed('subscriptions', { Name: 'Vercel', 'Sync key': 'sub:vercel', 'Renews on': '2026-12-03' });
    const clock = new ManualClock('2026-11-20T06:00:00Z');
    const a = await workspace('ws_a', clock);
    expect((await a.runStream('calendar', 'renewals')).ok).toBe(true);
    const [calA] = [...cal.calendars.keys()];
    expect(cal.calendars.get(calA!)!.description).toContain(workspaceMarker(workspaceTagOf('ws_a')));

    // Workspace B's create response is lost: it must adopt ITS OWN calendar, never A's (same name).
    const b = await workspace('ws_b', clock);
    const handle = cal.handle;
    cal.handle = (c) => {
      const res = handle(c);
      return c.method === 'POST' && c.url.pathname === '/calendar/v3/calendars' ? new Response('{}', { status: 503 }) : res;
    };
    expect((await b.runStream('calendar', 'renewals')).ok).toBe(false);
    cal.handle = handle;
    expect((await b.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.calendars.size).toBe(2);
    const calB = [...cal.calendars.keys()].find((id) => id !== calA)!;
    expect(b.state.getCursor<{ calendarId: string }>('calendar', 'renewals', 'default')!.calendarId).toBe(calB);
    expect(cal.calendars.get(calB)!.description).toContain(workspaceMarker(workspaceTagOf('ws_b')));
    const id = renewalEventId('sub:vercel', '2026-12-03');
    for (const c of [calA!, calB]) expect([...liveEvents(cal, c).keys()]).toEqual([id]);
    expect(liveEvents(cal, calA).get(id)!.body.extendedProperties).toEqual({ private: { krnlSource: 'krnl-renewals', krnlWorkspace: workspaceTagOf('ws_a') } });

    // A's events copied into B's calendar (or anyone else's tagged events) are not B's to delete,
    // and a day later both reconcile without touching each other.
    const foreign = renewalEventId('sub:foreign', '2026-12-09');
    cal.calendars.get(calB)!.events.set(foreign, { id: foreign, status: 'confirmed', body: { id: foreign, extendedProperties: { private: { krnlSource: 'krnl-renewals', krnlWorkspace: workspaceTagOf('ws_a') } } } });
    clock.advance(25 * 3600_000);
    cal.calls.length = 0;
    expect((await b.runStream('calendar', 'renewals')).ok).toBe(true);
    expect((await a.runStream('calendar', 'renewals')).ok).toBe(true);
    expect(cal.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    expect(liveEvents(cal, calB).has(foreign)).toBe(true);
    for (const c of [calA!, calB]) expect(liveEvents(cal, c).has(id)).toBe(true);
    const lists = cal.calls.filter((c) => c.url.pathname.endsWith('/events') && c.method === 'GET');
    expect(lists.map((c) => c.url.searchParams.getAll('privateExtendedProperty')).sort()).toEqual(
      [
        ['krnlSource=krnl-renewals', `krnlWorkspace=${workspaceTagOf('ws_a')}`],
        ['krnlSource=krnl-renewals', `krnlWorkspace=${workspaceTagOf('ws_b')}`],
      ].sort(),
    );
    await a.close();
    await b.close();
  });
});
