// @vitest-environment happy-dom
// The page's first script asks what the page opens with while the app is on its way, and the app takes those answers. Each question is
// a wait far from the server, so what counts here is who asks, and that nobody asks twice.
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { api } from '../shared/api';
import { ConvexReactClient, nameOf } from '../src/backend/client';
import { askFirst, takeFirstAsk } from '../src/lib/firstAsk';
import { prefetchData } from '../src/lib/prefetch';
import { keepFrame, keptToday } from '../src/shell/firstFrame';

const WS = 'm57038n4jf9xgxh2kp9h21xk3wc2yx65';
const PROJECT = 'kh7038n4jf9ycx1gjdrep1sw3ayx61ae';
const PAGES = [
  '',
  'today',
  'inbox',
  'my-issues',
  'docs',
  'chat',
  'agents',
  'settings',
  `p/${PROJECT}`,
  `p/${PROJECT}/issues`,
].map((page) => `/w/${WS}/${page}`);

type Call = { kind: string; path: string; args: object };
/** Every request to /api/rpc: who asked, and what. */
let asked: { bearer: string; calls: Call[] }[] = [];
let answer: (calls: Call[]) => Response | Promise<Response>;
const values = (calls: Call[]) =>
  Response.json({
    results: calls.map(({ path }) => ({ status: 'success', value: `answer to ${path}`, deps: [], at: [1, 1] })),
  });

beforeEach(() => {
  asked = [];
  answer = values;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { calls } = JSON.parse(init.body as string) as { calls: Call[] };
    asked.push({ bearer: new Headers(init.headers).get('authorization')!, calls });
    return answer(calls);
  });
});
afterEach(() => vi.unstubAllGlobals());

const grant = (accessToken = 'mine') => Promise.resolve(Response.json({ accessToken }));

/** The app as it starts: signed in with the same grant, it asks who this is and what its page opens with. */
async function start(path: string, given = grant()) {
  const { accessToken } = await (await given).clone().json();
  const client = new ConvexReactClient('', { asked: takeFirstAsk() });
  client.setAuth(async () => accessToken);
  client.subscribe(nameOf(api.users.me), {}, () => {});
  prefetchData(client, path);
  await expect.poll(() => client.current(nameOf(api.users.me), {}).value).toBe('answer to users:me');
  return client;
}

test.each(PAGES)('the app asks for nothing the first script has asked: %s', async (path) => {
  const given = grant();
  askFirst(given, path);
  const client = await start(path, given);
  expect(asked).toHaveLength(1);
  expect(asked[0].bearer).toBe('Bearer mine');
  expect(asked[0].calls.length).toBeGreaterThan(4);
  expect(asked[0].calls.every(({ kind }) => kind === 'query')).toBe(true);
  // Nor does the first script itself ask twice.
  expect(new Set(asked[0].calls.map((call) => JSON.stringify(call))).size).toBe(asked[0].calls.length);
  await client.close();
});

test('what it asks is what the app asks by itself', async () => {
  const path = PAGES[1];
  askFirst(grant(), path);
  const early = takeFirstAsk()!;
  await early.answered;
  const client = await start(path);
  const [first, own] = asked.map(({ calls }) => calls.toSorted((a, b) => a.path.localeCompare(b.path)));
  expect(own).toEqual(first);
  await client.close();
});

test('the grant is still there for the app to read', async () => {
  const given = grant();
  askFirst(given, PAGES[1]);
  await takeFirstAsk()!.answered;
  expect(await (await given).json()).toEqual({ accessToken: 'mine' });
});

test.each([
  ['was refused', () => new Response(null, { status: 401 })],
  ['found the workspace asleep', () => new Response(null, { status: 503 })],
  ['was lost', () => Promise.reject(new TypeError('Failed to fetch'))],
])('the app asks for itself where the first script %s', async (_, fails) => {
  answer = () => {
    answer = values;
    return fails();
  };
  askFirst(grant(), PAGES[1]);
  const client = await start(PAGES[1]);
  expect(asked).toHaveLength(2);
  expect(asked[1].calls).toHaveLength(asked[0].calls.length);
  await client.close();
});

test('an answer given to another sign-in is never shown', async () => {
  answer = (calls) => {
    answer = values;
    return Response.json({ results: calls.map(() => ({ status: 'success', value: 'somebody else', deps: [] })) });
  };
  askFirst(grant('theirs'), PAGES[1]);
  const client = await start(PAGES[1]);
  expect(asked.map(({ bearer }) => bearer)).toEqual(['Bearer theirs', 'Bearer mine']);
  await client.close();
});

test('nothing is asked without a token, or for a page outside a workspace', async () => {
  askFirst(Promise.resolve(new Response(null, { status: 401 })), PAGES[1]);
  await expect(takeFirstAsk()!.answered).rejects.toThrow('No token');
  for (const path of [undefined, '/', '/welcome', '/w/mistyped/today']) {
    askFirst(grant(), path);
    const { calls, answered } = takeFirstAsk()!;
    await answered;
    expect(calls).toEqual([]);
  }
  expect(asked).toEqual([]);
});

test('the first page asks for Today where the sidebar was last kept', () => {
  localStorage.clear();
  expect(keptToday()).toBeUndefined();
  document.body.innerHTML = `<div><nav data-slot="rail"><button>Verify</button><a href="/w/${WS}/inbox">Inbox</a><a href="/w/other/p/p1">Launch</a></nav></div>`;
  keepFrame(document.body.firstElementChild!);
  expect(keptToday()).toBe(`/w/${WS}/today`);
});
