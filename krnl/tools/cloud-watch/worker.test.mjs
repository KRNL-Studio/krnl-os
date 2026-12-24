import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Watch } from './worker.js';

const DASHBOARD = 'https://app.krnlcloud.app/healthz';
const SITE = 'https://os.krnl.studio/';
const START = Date.UTC(2026, 11, 24, 7, 0);

/** The outside check with a clock of its own. `world` says which addresses are down, and whether mail is refused. */
function outside() {
  const kept = new Map();
  const world = { down: {}, refuse: false };
  const mails = [];
  globalThis.fetch = async (url, init) => {
    if (url === 'https://api.resend.com/emails') {
      if (world.refuse) return new Response(null, { status: 500 });
      assert.equal(init.headers.authorization, 'Bearer the key');
      mails.push(JSON.parse(init.body));
      return Response.json({ id: 'one' });
    }
    if (world.down[url] === 'silent') throw new DOMException('too slow', 'TimeoutError');
    if (world.down[url]) return new Response('another page', { status: world.down[url] });
    return new Response('KRNL OS, run for you. The centre of all your work.');
  };
  const storage = { get: async (key) => structuredClone(kept.get(key)), put: async (key, value) => void kept.set(key, value) };
  const watch = new Watch({ storage }, { KRNL_CLOUD_RESEND_API_KEY: 'the key', TO: 'operator@example.test' });
  let checks = 0;
  const check = async (times = 1) => {
    for (; times; times--) await watch.fetch(new Request(`https://watch/?at=${START + checks++ * 120_000}`));
  };
  return { world, mails, check };
}

test('while everything answers nobody is told anything', async () => {
  const { mails, check } = outside();
  await check(5);
  assert.deepEqual(mails, []);
});

test('an address that stays down is told once, and once more when it is back', async () => {
  const { world, mails, check } = outside();
  await check();
  world.down[DASHBOARD] = 'silent';
  await check(2);
  assert.deepEqual(mails, []);
  await check(4);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ['operator@example.test']);
  assert.equal(mails[0].subject, 'Down: The KRNL Cloud dashboard');
  assert.match(mails[0].text, /has been down since 2026-12-24 07:02 UTC\. It did not answer\./);
  world.down = {};
  await check(3);
  assert.equal(mails.length, 2);
  assert.equal(mails[1].subject, 'Back: The KRNL Cloud dashboard');
  assert.match(mails[1].text, /answering again after 12 minutes/);
});

test('a restart that is over before the third check is not worth a mail', async () => {
  const { world, mails, check } = outside();
  world.down[DASHBOARD] = 503;
  await check(2);
  world.down = {};
  await check();
  world.down[DASHBOARD] = 503;
  await check(2);
  assert.deepEqual(mails, []);
});

test('another page in its place counts as down', async () => {
  const { world, mails, check } = outside();
  world.down[SITE] = 200;
  await check(3);
  assert.equal(mails[0].subject, 'Down: The KRNL OS site');
  assert.match(mails[0].text, /answered without the words "The centre of all your work"/);
});

test('one that comes back as another goes down is one mail', async () => {
  const { world, mails, check } = outside();
  world.down[DASHBOARD] = 502;
  await check(4);
  world.down[SITE] = 'silent';
  await check(2);
  delete world.down[DASHBOARD];
  await check();
  assert.deepEqual(mails.map((mail) => mail.subject), [
    'Down: The KRNL Cloud dashboard',
    'Down: The KRNL OS site. Back: The KRNL Cloud dashboard',
  ]);
});

test('a mail that is refused is sent at the next check', async () => {
  const { world, mails, check } = outside();
  world.down[DASHBOARD] = 502;
  world.refuse = true;
  await check(4);
  assert.deepEqual(mails, []);
  world.refuse = false;
  await check(2);
  assert.equal(mails.length, 1);
  assert.match(mails[0].text, /since 2026-12-24 07:00 UTC/);
});
