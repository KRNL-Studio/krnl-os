import type { Page } from '@playwright/test';
import { expect, settle, test } from './app';

/* What the page does while something moves, with the processor slowed four times. A shared runner has no graphics card and cannot
   promise a frame rate, so these count the work itself: what React and the browser are asked to do for each step. */

async function measure(page: Page, act: () => Promise<void>) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const read = async () => new Map((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
  await page.evaluate(() => {
    const long: number[] = [];
    new PerformanceObserver((list) => long.push(...list.getEntries().map((e) => Math.round(e.duration)))).observe({
      type: 'longtask',
    });
    Object.assign(window, { __long: long });
  });
  const before = await read();
  await act();
  const after = await read();
  const long = await page.evaluate(() => (window as unknown as { __long: number[] }).__long);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  await cdp.detach();
  const spent = (name: string) => after.get(name)! - before.get(name)!;
  return {
    longest: Math.max(0, ...long),
    layouts: spent('LayoutCount'),
    layout: spent('LayoutDuration') * 1000,
    script: spent('ScriptDuration') * 1000,
  };
}

/** A freeze of the app's own comes every time. A shared computer has one of its own now and then, so the best of three counts. */
async function work(page: Page, act: () => Promise<void>, freeze = Infinity) {
  let seen = await measure(page, act);
  for (let again = 2; again && seen.longest >= freeze; again--) seen = await measure(page, act);
  return seen;
}

const STEPS = 60;
const today = (inbox: string) => inbox.replace(/inbox$/, 'today');

test('the day is dragged with one small piece of layout a step', async ({ page, app }) => {
  // The page is somewhere it is noon, so the whole drag is in the past at any hour.
  const west = new Date().getUTCHours() - 12;
  const zone = await page.context().newCDPSession(page);
  await zone.send('Emulation.setTimezoneOverride', { timezoneId: `Etc/GMT${west < 0 ? west : `+${west}`}` });
  await page.goto(app.url(today(app.routes.inbox)));
  await settle(page);
  const strip = page.getByRole('slider', { name: /^Look back/ });
  const box = (await strip.boundingBox())!;
  const drag = async () => {
    for (let i = 0; i <= STEPS; i++)
      await page.mouse.move(box.x + box.width * (0.02 + (0.2 * i) / STEPS), box.y + box.height / 2);
  };
  await page.mouse.move(box.x + box.width * 0.02, box.y + box.height / 2);
  await page.mouse.down();
  // The first time across, the words of each moment are new.
  await drag();
  const seen = await work(page, drag, 150);
  await page.mouse.up();
  // Each step writes a time on the hand, which is laid out alone. The words change now and then. The line and the print move by themselves.
  expect(seen.layouts).toBeLessThan(STEPS * 1.2);
  expect(seen.layout / STEPS).toBeLessThan(2);
  expect(seen.script / STEPS).toBeLessThan(8);
  expect(seen.longest).toBeLessThan(150);
});

test('a place that was open before comes back without a freeze, and then nothing runs', async ({ page, app }) => {
  await page.goto(app.url(today(app.routes.inbox)));
  await settle(page);
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  const go = async () => {
    for (const [link, heading] of [
      ['Inbox', 'Nothing needs you.'],
      ['Docs', 'Docs'],
      ['Launch', 'Launch'],
      ['Today', ''],
    ]) {
      await rail
        .getByRole('link', { name: new RegExp(`^${link}\\b`) })
        .first()
        .click();
      if (heading) await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
    }
    // The print has settled when it stops drawing.
    await settle(page);
  };
  await go();
  const seen = await work(page, go, 250);
  expect(seen.layouts).toBeLessThan(40);
  expect(seen.longest).toBeLessThan(250);
  await expect.poll(async () => (await work(page, () => page.waitForTimeout(400))).script).toBeLessThan(4);
});

test('a letter typed into Find is one small piece of work', async ({ page, app }) => {
  await page.goto(app.url(today(app.routes.inbox)));
  await settle(page);
  await page.keyboard.press('ControlOrMeta+k');
  const find = page.getByRole('dialog').getByRole('combobox');
  const words = 'launch plan';
  await find.pressSequentially(words);
  await find.fill('');
  const seen = await work(page, () => find.pressSequentially(words));
  expect(seen.layouts / words.length).toBeLessThan(4);
  expect(seen.script / words.length).toBeLessThan(50);
  expect(seen.longest).toBeLessThan(150);
});
