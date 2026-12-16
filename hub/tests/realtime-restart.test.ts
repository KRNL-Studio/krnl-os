// F04: a window left open while its core restarted with another realtime secret never heard a change again. The
// client kept handing Realtime the pass it had cached, the new core refused every join with it, and Realtime's own
// rejoins went on failing. Now a refused join drops that pass: the client fetches a new one and hands it over, and
// Realtime's next rejoin is accepted, which refreshes what the page shows. Nothing reloads.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';

type Channel = { topic: string; joined: boolean; joins: (string | null)[]; status: (s: string, e?: Error) => void };
type Fake = {
  held: string | null;
  channels: Channel[];
  /** The socket drops: every channel errors, as phoenix reports it. */
  drop: () => void;
  /** Phoenix's rejoin: each errored channel joins again with the pass the socket holds now. */
  rejoin: () => void;
  auth: () => Promise<void>;
};

// The server's identity: a pass is good while it is signed with this.
const server = vi.hoisted(() => ({ secret: 'first-launch', up: true, refuseTopics: false }));
const rt = vi.hoisted(() => ({ clients: [] as Fake[] }));

vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED', CHANNEL_ERROR: 'CHANNEL_ERROR' },
  RealtimeClient: class {
    me: Fake;
    authing: Promise<void> | null = null;
    constructor(
      _url: string,
      readonly opts: { accessToken: () => Promise<string | null> },
    ) {
      const join = (ch: Channel) => {
        ch.joins.push(this.me.held);
        ch.joined = !server.refuseTopics && !!this.me.held && this.me.held.endsWith(`.${server.secret}`);
        if (ch.joined) ch.status('SUBSCRIBED');
        else
          ch.status(
            'CHANNEL_ERROR',
            new Error('Unauthorized: you do not have permissions to read from this Channel topic'),
          );
      };
      this.me = {
        held: null,
        channels: [],
        drop: () => {
          for (const ch of this.me.channels) {
            ch.joined = false;
            ch.status('CHANNEL_ERROR', new Error('socket closed'));
          }
        },
        rejoin: () => {
          for (const ch of this.me.channels) if (!ch.joined) join(ch);
        },
        auth: () => this.authing ?? Promise.resolve(),
      };
      this.join = join;
      rt.clients.push(this.me);
    }
    join: (ch: Channel) => void;
    setAuth() {
      const asked = this.opts.accessToken().then((token) => {
        this.me.held = token;
      });
      this.authing = asked;
      return asked;
    }
    channel(topic: string) {
      const ch: Channel = { topic, joined: false, joins: [], status: () => {} };
      const api = {
        on: () => api,
        subscribe: (status: Channel['status']) => {
          ch.status = status;
          this.me.channels.push(ch);
          this.join(ch);
          return api;
        },
      };
      return api;
    }
    removeChannel() {
      return Promise.resolve('ok');
    }
    disconnect() {
      return Promise.resolve();
    }
  },
}));

const TOPIC = 'atlas-wW1-0123';
const DOCS_TOPIC = 'atlas-wW1-0456';

/** A home whose `issues:list` names a workspace topic. Passes are signed with the server's secret of the moment. */
function home() {
  const state = { passes: 0, lists: 0 };
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (path, init) => {
      if (!server.up) throw new TypeError('Failed to fetch');
      if (path === '/api/realtime-token') {
        state.passes++;
        const claims = btoa(JSON.stringify({ atlas_workspaces: { W1: true } }));
        return Response.json({ pass: { token: `head.${claims}.${server.secret}`, expiresAt: Date.now() + 600_000 } });
      }
      const { calls } = JSON.parse(String(init?.body)) as { calls: { path: string }[] };
      return Response.json({
        results: calls.map((call) => {
          if (call.path === 'issues:list') state.lists++;
          const topic = call.path === 'docs:list' ? DOCS_TOPIC : TOPIC;
          return { status: 'success', value: state.lists, deps: [{ topic, tables: ['issues'] }] };
        }),
      });
    },
  };
  const client = new ConvexReactClient('', { transport, realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });
  clients.push(client);
  return { client, state, realtime: rt.clients[rt.clients.length - 1] };
}

const clients: ConvexReactClient[] = [];

beforeEach(() => {
  server.secret = 'first-launch';
  server.up = true;
  server.refuseTopics = false;
  // Only the clock is pinned, so the pass's age can be moved on; timers and promises run as they do.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  rt.clients.length = 0;
  vi.useRealTimers();
});

/** Signs in and watches `issues:list` until its topic is joined. */
async function listening() {
  const h = home();
  await new Promise<boolean>((done) => h.client.setAuth(async () => 'launch-token', done));
  h.client.subscribe('issues:list', {}, () => {});
  await vi.waitFor(() => expect(h.realtime.channels[0]?.joined).toBe(true));
  return h;
}

test('after the core restarts with a new secret, the open page gets a new pass and joins again by itself', async () => {
  const { realtime, state } = await listening();
  expect(state.passes).toBe(1);
  // Some minutes later the core stops: the socket drops while nothing answers.
  vi.setSystemTime(new Date('2026-12-16T10:03:00Z'));
  server.up = false;
  realtime.drop();
  await realtime.auth();
  // It starts again, signing passes with a secret of its own. The socket reconnects and rejoins with the old pass,
  // which the new core refuses.
  server.secret = 'second-launch';
  server.up = true;
  const listed = state.lists;
  realtime.rejoin();
  expect(realtime.channels[0].joined).toBe(false);
  // The refusal makes the client ask for a new pass and hand it to Realtime.
  await vi.waitFor(() => expect(realtime.held).toMatch(/\.second-launch$/));
  // Realtime's own next rejoin carries it, is accepted, and the page refreshes what it shows.
  realtime.rejoin();
  expect(realtime.channels[0].joined).toBe(true);
  expect(realtime.channels[0].joins.at(-1)).toMatch(/\.second-launch$/);
  await vi.waitFor(() => expect(state.lists).toBeGreaterThan(listed));
});

test('a core that kept its secret takes the old pass, and no new one is asked for', async () => {
  const { realtime, state } = await listening();
  vi.setSystemTime(new Date('2026-12-16T10:03:00Z'));
  server.up = false;
  realtime.drop();
  await realtime.auth();
  server.up = true;
  realtime.rejoin();
  expect(realtime.channels[0].joined).toBe(true);
  // The drop asked once, while the core was down, and kept the pass it had.
  expect(state.passes).toBe(1);
  expect(realtime.held).toMatch(/\.first-launch$/);
});

test('channels refused together ask for one pass, and a pass just fetched is not asked for again', async () => {
  const { client, realtime, state } = await listening();
  client.subscribe('docs:list', {}, () => {});
  await vi.waitFor(() =>
    expect(realtime.channels.filter((c) => c.joined).map((c) => c.topic)).toEqual([TOPIC, DOCS_TOPIC]),
  );
  vi.setSystemTime(new Date('2026-12-16T10:03:00Z'));
  server.secret = 'second-launch';
  // Both channels drop and are refused: four refusals, one request.
  realtime.drop();
  realtime.rejoin();
  await realtime.auth();
  await vi.waitFor(() => expect(state.passes).toBe(2));
  // Refused again straight away, before the new pass reached the joins: no third request.
  realtime.drop();
  await realtime.auth();
  expect(state.passes).toBe(2);
  realtime.rejoin();
  expect(realtime.channels.every((c) => c.joined)).toBe(true);
});

/** Lets the client's pending promises and zero-delay timers run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

test('a join refused whatever the pass asks for one less and less often, and at once again after a join goes through', async () => {
  const { realtime, state } = await listening();
  // Access to the topic is taken away: the core refuses every join, with any pass. Phoenix rejoins every ten seconds.
  server.refuseTopics = true;
  realtime.drop();
  const start = Date.parse('2026-12-16T10:03:00Z');
  for (let i = 0; i < 60; i++) {
    vi.setSystemTime(start + i * 10_000);
    realtime.rejoin();
    await settle();
    await settle();
  }
  // Ten minutes of refusals: a handful of passes, not one for every rejoin.
  expect(state.passes - 1).toBeGreaterThan(2);
  expect(state.passes - 1).toBeLessThan(10);
  // Access comes back and a join goes through; a core restarted later is asked at once again.
  server.refuseTopics = false;
  realtime.rejoin();
  expect(realtime.channels[0].joined).toBe(true);
  const asked = state.passes;
  vi.setSystemTime(start + 20 * 60_000);
  server.secret = 'third-launch';
  realtime.drop();
  realtime.rejoin();
  await vi.waitFor(() => expect(state.passes).toBe(asked + 1));
});
