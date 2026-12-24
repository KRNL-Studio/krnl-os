// When the browser client asks for its Realtime pass (POST /api/realtime-token). Signing in asked at once, before
// users.ensure had made the person's row on a first start, and both backends answer a person with no row with a
// 401 (krnl-api realtime_token, server/engine/runtime.ts topicAccess). The pass is now asked for when a query first
// names a topic, which the server only does for a person it knows. Nothing is asked without a token.
import { afterEach, expect, test, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import type { HomeTransport } from '../src/homes/transport';

// Realtime as realtime-js behaves for this: with an `accessToken` callback, setAuth() asks the callback and keeps
// the pass, a socket that opens with its first channel asks too unless a setAuth is already on its way, and a join
// carries the pass held when it is sent (RealtimeChannel.subscribe), which the server needs.
type Fake = { auth: () => Promise<void>; topics: string[]; joins: (string | null)[] };
const rt = vi.hoisted(() => ({ clients: [] as Fake[] }));
vi.mock('@supabase/realtime-js', () => ({
  REALTIME_SUBSCRIBE_STATES: { SUBSCRIBED: 'SUBSCRIBED' },
  RealtimeClient: class {
    open = false;
    authing: Promise<void> | null = null;
    held: string | null = null;
    me: Fake;
    constructor(
      _url: string,
      readonly opts: { accessToken: () => Promise<string | null> },
    ) {
      this.me = { auth: () => this.authing ?? Promise.resolve(), topics: [], joins: [] };
      rt.clients.push(this.me);
    }
    setAuth() {
      const asked = this.opts.accessToken().then((token) => {
        this.held = token;
        if (this.authing === asked) this.authing = null;
      });
      this.authing = asked;
      return asked;
    }
    channel(topic: string) {
      this.me.topics.push(topic);
      return {
        on() {
          return this;
        },
        subscribe: () => {
          this.me.joins.push(this.held);
          if (this.open) return;
          this.open = true;
          if (!this.authing) void this.setAuth();
        },
      };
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

/** A pass as the server signs one: its claims name the workspaces it covers. It never runs out in a test. */
const pass = (n: number) => ({
  token: `head.${btoa(JSON.stringify({ atlas_workspaces: { W1: true } }))}.sig${n}`,
  expiresAt: Number.MAX_SAFE_INTEGER,
});

/** A home whose `issues:list` answers name a workspace topic and whose `users:me` answers name none, as the server
 *  tells a person with no row yet. It records every pass request and the bearer it came with. */
function home() {
  const passes: (string | null)[] = [];
  const transport: HomeTransport = {
    homeId: 'local',
    remote: false,
    origin: '',
    realtime: () => null,
    fetch: async (path, init) => {
      const bearer = new Headers(init?.headers).get('authorization');
      if (path === '/api/realtime-token') {
        passes.push(bearer);
        return Response.json({ pass: pass(passes.length) });
      }
      const { calls } = JSON.parse(String(init?.body)) as { calls: { path: string }[] };
      return Response.json({
        results: calls.map((call) => ({
          status: 'success',
          value: null,
          deps: call.path === 'issues:list' ? [{ topic: TOPIC, tables: ['issues'] }] : [],
        })),
      });
    },
  };
  const client = new ConvexReactClient('', { transport, realtimeUrl: 'https://realtime.test', realtimeKey: 'test' });
  clients.push(client);
  const nth = rt.clients.length;
  return { client, passes, live: () => vi.waitUntil(() => rt.clients[nth]) };
}

const clients: ConvexReactClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  rt.clients.length = 0;
});

/** Resolves once the client says whether the sign-in holds. */
const signIn = (client: ConvexReactClient, token: string | null) =>
  new Promise<boolean>((done) => client.setAuth(async () => token, done));

/** Subscribes to `name` and resolves with its first answer. */
const watch = (client: ConvexReactClient, name: string) =>
  new Promise<void>((done) => {
    client.subscribe(name, {}, done);
  });

test('signing in asks for no Realtime pass before a query names a topic', async () => {
  const { client, passes } = home();
  expect(await signIn(client, 'launch-token')).toBe(true);
  // users:me for a person with no row yet: the server names no topic, so there is no connection to listen with.
  await watch(client, 'users:me');
  expect(rt.clients).toEqual([]);
  expect(passes).toEqual([]);
});

test('the first topic a query names asks for one pass, with the sign-in token', async () => {
  const { client, passes, live } = home();
  await signIn(client, 'launch-token');
  await watch(client, 'issues:list');
  const realtime = await live();
  await vi.waitFor(() => expect(realtime.topics).toEqual([TOPIC]));
  await vi.waitFor(() => expect(passes).toEqual(['Bearer launch-token']));
  await realtime.auth();
  expect(passes).toHaveLength(1);
});

test('the first join after signing in carries the pass, so the server accepts it', async () => {
  const { client, live } = home();
  await signIn(client, 'launch-token');
  await watch(client, 'issues:list');
  const realtime = await live();
  await vi.waitFor(() => expect(realtime.joins).toHaveLength(1));
  expect(realtime.joins).toEqual([pass(1).token]);
});

test('without a token no pass is asked for, even when a channel opens', async () => {
  const signedOut = home();
  await watch(signedOut.client, 'issues:list');
  const first = await signedOut.live();
  await vi.waitFor(() => expect(first.topics).toEqual([TOPIC]));
  await first.auth();

  const noToken = home();
  expect(await signIn(noToken.client, null)).toBe(false);
  await watch(noToken.client, 'issues:list');
  const second = await noToken.live();
  await vi.waitFor(() => expect(second.topics).toEqual([TOPIC]));
  await second.auth();

  expect(signedOut.passes).toEqual([]);
  expect(noToken.passes).toEqual([]);
});

test('a client that is listening gets a pass for a new sign-in at once', async () => {
  const { client, passes, live } = home();
  await signIn(client, 'first-token');
  await watch(client, 'issues:list');
  const realtime = await live();
  await vi.waitFor(() => expect(passes).toEqual(['Bearer first-token']));
  await realtime.auth();
  await signIn(client, 'second-token');
  await vi.waitFor(() => expect(passes).toEqual(['Bearer first-token', 'Bearer second-token']));
  await realtime.auth();
  expect(passes).toHaveLength(2);
});
