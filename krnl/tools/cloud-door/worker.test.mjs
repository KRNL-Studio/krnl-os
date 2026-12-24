import assert from 'node:assert/strict';
import { test } from 'node:test';

const env = { DOOR_KEY: 'the key' };
let copies = 0;

/** A fresh worker, and what it asked for. `answers` maps a host to its status, and whether it came down the tunnel. */
async function door(answers) {
  const { default: worker } = await import(`./worker.js?${copies++}`);
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push({ url: String(url), ...init });
    const [status, marked] = [answers[url.host]].flat();
    if (!status) throw new TypeError('refused');
    return new Response(null, { status, headers: marked ? { 'x-krnl-door': '1' } : {} });
  };
  const visit = (url, init = {}) =>
    worker.fetch(new Request(url, { ...init, headers: { 'cf-connecting-ip': '203.0.113.7', ...init.headers } }), env);
  return { asked, visit };
}
const TUNNEL = 'way-in.krnlcloud.app';
const FLY = 'krnl-cloud.fly.dev';

test('a request goes down the tunnel with its own host, its caller and the key', async () => {
  const { asked, visit } = await door({ [TUNNEL]: [302, true] });
  const forged = { 'x-krnl-door-host': 'other.krnlcloud.app', 'x-krnl-door-key': 'a guess', 'x-krnl-door-caller': '10.0.0.1' };
  const answer = await visit('https://acme.krnlcloud.app/w/1?x=2', { headers: forged });
  assert.equal(answer.status, 302);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, `https://${TUNNEL}/w/1?x=2`);
  assert.equal(asked[0].redirect, 'manual');
  assert.equal(asked[0].headers.get('x-krnl-door-host'), 'acme.krnlcloud.app');
  assert.equal(asked[0].headers.get('x-krnl-door-key'), 'the key');
  assert.equal(asked[0].headers.get('x-krnl-door-caller'), '203.0.113.7');
});

test("an error of the workspace's own is passed on", async () => {
  const { asked, visit } = await door({ [TUNNEL]: [502, true] });
  assert.equal((await visit('https://acme.krnlcloud.app/')).status, 502);
  assert.equal(asked.length, 1);
});

test("while the tunnel is down, requests go to Fly's address", async () => {
  const { asked, visit } = await door({ [TUNNEL]: 530, [FLY]: 200 });
  const post = { method: 'POST', body: '{}', duplex: 'half' };
  assert.equal((await visit('https://acme.krnlcloud.app/api/rpc', post)).status, 530);
  assert.equal((await visit('https://acme.krnlcloud.app/api/rpc', post)).status, 200);
  assert.deepEqual(asked.map((a) => new URL(a.url).host), [TUNNEL, FLY]);

  for (const down of [530, undefined]) {
    const other = await door({ [TUNNEL]: down, [FLY]: 200 });
    assert.equal((await other.visit('https://acme.krnlcloud.app/')).status, 200);
  }
});

test("the tunnel's own name is passed on as it came", async () => {
  const { default: worker } = await import(`./worker.js?${copies++}`);
  const asked = [];
  globalThis.fetch = async (request) => (asked.push(request), new Response(null, { status: 404 }));
  const request = new Request(`https://${TUNNEL}/healthz`, { headers: { 'x-krnl-door-key': 'a guess' } });
  assert.equal((await worker.fetch(request, env)).status, 404);
  assert.deepEqual(asked, [request]);
});

test('plain HTTP moves to HTTPS before anything is passed on', async () => {
  const { asked, visit } = await door({});
  const answer = await visit('http://acme.krnlcloud.app/w/1?x=2');
  assert.equal(answer.status, 301);
  assert.equal(answer.headers.get('location'), 'https://acme.krnlcloud.app/w/1?x=2');
  assert.equal(asked.length, 0);
});
