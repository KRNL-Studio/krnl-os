// The script on the status page of a workspace that is being set up, in a pretend page with a pretend clock.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const script = fs.readFileSync(new URL('../crates/krnl-cloud/src/ui/workspace-status.js', import.meta.url), 'utf8');
const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

/** `answer(n)` is what the nth ask gets: a status, an HTTP code, an Error, or null for no answer at all. The page has
 *  nothing else the script could touch, so it fails if it moves the focus or changes the words. */
function open(answer, { shown = 'provisioning', hidden = false } = {}) {
  let now = 0;
  let last = 0;
  let onShow;
  const timers = new Map();
  const asks = [];
  const page = { asks, reloads: 0, timers };
  const document = {
    hidden,
    getElementById: (id) => (id === 'workspace-status' ? { dataset: { status: shown } } : null),
    addEventListener: (event, run) => {
      assert.equal(event, 'visibilitychange');
      onShow = run;
    },
  };
  const later = (run, ms) => {
    timers.set(++last, { run, at: now + ms });
    return last;
  };
  vm.runInNewContext(script, {
    document,
    location: { pathname: '/workspaces/one/status', reload: () => { page.reloads += 1; } },
    setTimeout: later,
    clearTimeout: (id) => timers.delete(id),
    AbortSignal: { timeout: (ms) => ({ ms }) },
    fetch: async (path, options) => {
      asks.push({ at: now, path, accept: options.headers.Accept });
      const given = answer(asks.length);
      if (given === null) await new Promise((_, stop) => later(() => stop(new Error('no answer')), options.signal.ms));
      if (given instanceof Error) throw given;
      const code = typeof given === 'number' ? given : 200;
      return { status: code, ok: code === 200, json: async () => ({ status: given }) };
    },
  });
  const settle = () => new Promise((done) => setImmediate(done));
  page.wait = async (ms) => {
    const end = now + ms;
    for (;;) {
      const [id, next] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (!next || next.at > end) break;
      timers.delete(id);
      now = next.at;
      next.run();
      await settle();
    }
    now = end;
  };
  page.show = async (shown) => {
    document.hidden = !shown;
    onShow();
    await settle();
  };
  return page;
}

test('it asks every five seconds and shows the page again once, when the status changes', async () => {
  const page = open((n) => (n < 60 ? 'provisioning' : 'ready'));
  await page.wait(DAY);
  assert.equal(page.asks.length, 60);
  assert.deepEqual(page.asks[0], { at: 5 * SECOND, path: '/workspaces/one/status', accept: 'application/json' });
  assert.equal(page.asks[59].at, 300 * SECOND);
  assert.equal(page.reloads, 1);
  // The page is on its way out. Nothing asks again.
  await page.show(false);
  await page.show(true);
  assert.equal(page.asks.length, 60);
  assert.equal(page.reloads, 1);
});

test('a payment that arrives is a change too', async () => {
  const page = open((n) => (n < 3 ? 'pending_checkout' : 'provisioning'), { shown: 'pending_checkout' });
  await page.wait(DAY);
  assert.equal(page.asks.length, 3);
  assert.equal(page.reloads, 1);
});

test('a hidden tab asks nothing, and at once when somebody looks at it', async () => {
  const page = open((n) => (n < 2 ? 'provisioning' : 'ready'));
  await page.wait(5 * SECOND);
  await page.show(false);
  await page.wait(5 * DAY);
  assert.equal(page.asks.length, 1);
  await page.show(true);
  assert.equal(page.asks.length, 2);
  assert.equal(page.reloads, 1);

  const behind = open(() => 'ready', { hidden: true });
  await behind.wait(DAY);
  assert.equal(behind.asks.length, 0);
  await behind.show(true);
  assert.equal(behind.reloads, 1);
});

test('after ten minutes it asks once a minute', async () => {
  const page = open(() => 'provisioning');
  await page.wait(600 * SECOND);
  assert.equal(page.asks.length, 120);
  await page.wait(DAY - 600 * SECOND);
  assert.equal(page.asks.length, 120 + 1430);
  assert.equal(page.reloads, 0);
});

test('an error, a lost connection or no answer is asked again', async () => {
  const page = open((n) => [new Error('offline'), 503, null, 'provisioning', 'ready'][n - 1]);
  await page.wait(DAY);
  assert.equal(page.asks.length, 5);
  assert.equal(page.reloads, 1);
});

test('the page says so when the sign-in has ended or the workspace is gone', async () => {
  for (const code of [401, 404]) {
    const page = open(() => code);
    await page.wait(DAY);
    assert.equal(page.asks.length, 1);
    assert.equal(page.reloads, 1);
  }
});

test('hiding and showing the tab quickly keeps one timer', async () => {
  const page = open(() => 'provisioning');
  for (let i = 0; i < 20; i++) {
    await page.show(false);
    await page.show(true);
  }
  assert.equal(page.timers.size, 1);
});
