import { createHash } from 'node:crypto';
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

test('a canvas shows its titles from far away, is a picture of its own only while somebody is at it, and holds the controls of one card', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: 'Wide canvases' });
  const cards = Array.from({ length: 40 }, (_, i) => ({
    id: `c${i}`,
    x: (i % 20) * 460,
    y: Math.floor(i / 20) * 300,
    width: { mode: 'fixed', value: 380 },
    height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: `t${i}`, kind: i ? 'text' : 'title', text: i ? `Step ${i + 1}` : 'The goal' }],
    children: [],
  }));
  const board = JSON.stringify({ id: 'wide', name: 'Wide', cards, arrows: [], links: [], flow: false });
  const boardId = await app.rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Wide ${app.stamp}`, board });
  await page.clock.install();
  await page.goto(app.url(app.routes.board.replace(app.ids.projectId, projectId).replace(app.ids.boardId, boardId)));
  const canvas = page.frameLocator('iframe[title^="Canvas:"]');
  await expect(canvas.locator('#viewport > .card.far')).toHaveCount(cards.length);
  await expect(page.locator('[data-board-preview]')).toBeHidden();

  // A title is large enough to read from here. The words of the other cards are not, and are left out.
  await expect(canvas.getByText('The goal')).toBeVisible();
  await expect(canvas.getByText('Step 2', { exact: true })).toBeHidden();

  /* What moves is a picture of its own while somebody is at the canvas. One kept at rest is tens of megabytes on a sharp screen,
     and hundreds when the zoom is on it, as it is kept at the size of 100%. */
  const cdp = await page.context().newCDPSession(page);
  const middle = (await page.locator('iframe[title^="Canvas:"]').boundingBox())!;
  let layers: { layerId: string; width: number; height: number; drawsContent: boolean }[] = [];
  cdp.on('LayerTree.layerTreeDidChange', (tree) => (layers = tree.layers ?? layers));
  await cdp.send('LayerTree.enable');
  const kept = async () => {
    const large = layers.filter((l) => l.drawsContent && l.width * l.height > (middle.width * middle.height) / 2);
    const why = await Promise.all(
      large.map(({ layerId }) =>
        // One that has gone meanwhile has no reasons.
        cdp.send('LayerTree.compositingReasons', { layerId }).then(
          (r) => r.compositingReasonIds,
          () => [],
        ),
      ),
    );
    return why.filter((reasons) => reasons.includes('WillChangeTransform')).length;
  };
  const pan = async () => {
    await page.mouse.move(middle.x + middle.width / 2, middle.y + middle.height / 2);
    let by = 4;
    const step = async () => {
      await page.mouse.wheel((by = -by), 0);
      return kept();
    };
    await expect.poll(step).toBeGreaterThan(0);
    await page.clock.fastForward(16_000);
    await expect.poll(kept).toBe(0);
  };
  await pan();
  for (let i = 0; i < 3; i++) await canvas.getByRole('button', { name: 'Zoom in' }).click();
  await expect(canvas.locator('#viewport > .card.far')).toHaveCount(0);
  await pan();

  // The buttons to add to a card, and to move and remove each part, are in the one that is selected.
  await canvas.locator('[data-act="fit"]').click();
  const controls = canvas.locator('#viewport :is(.grip, .adder)');
  await expect(controls).toHaveCount(0);
  await canvas.getByText('The goal').click();
  await expect(controls).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(controls).toHaveCount(0);
});

test('a photo on a canvas is held at the size it is seen at, and the file itself is what is saved', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: 'Photo canvases' });
  await page.goto(app.url(app.routes.issues));
  const photo = Buffer.from(
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      [canvas.width, canvas.height] = [2400, 1700];
      const g = canvas.getContext('2d')!;
      for (let i = 0; i < 24; i++) {
        g.fillStyle = `hsl(${i * 15} 70% 50%)`;
        g.fillRect(i * 100, 0, 100, 1700);
      }
      return canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
    }),
    'base64',
  );
  const name = `${createHash('sha256').update(photo).digest('hex')}.jpg`;
  const card = (id: string, x: number, component: object) => ({
    id,
    x,
    y: 0,
    width: { mode: 'fixed', value: 380 },
    height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: `${id}-part`, ...component }],
    children: [],
  });
  const cards = [card('a', 0, { kind: 'image', media: name }), card('b', 6000, { kind: 'title', text: 'Far away' })];
  const board = JSON.stringify({ id: 'photo', name: 'Photo', cards, arrows: [], links: [], flow: false });
  const boardId = await app.rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Photo ${app.stamp}`, board });
  const to = new URL(await app.rpc('mutation', 'boards:uploadUrl', { boardId }), page.url());
  const stored = await page.request.post(app.url(`${to.pathname}${to.search}`), {
    headers: { 'content-type': 'image/jpeg' },
    data: photo,
  });
  await app.rpc('mutation', 'boards:addMedia', { boardId, name, storageId: (await stored.json()).storageId });

  await page.goto(app.url(app.routes.board.replace(app.ids.projectId, projectId).replace(app.ids.boardId, boardId)));
  const picture = page.frameLocator('iframe[title^="Canvas:"]').locator('.cmp.image img');
  /** The picture's own width in pixels, beside the width it is seen at. */
  const widths = () =>
    picture.evaluate((img: HTMLImageElement) => ({
      held: img.naturalWidth,
      seen: img.getBoundingClientRect().width * devicePixelRatio,
      height: img.offsetHeight / img.offsetWidth,
    }));
  await expect.poll(async () => (await widths()).held).toBeGreaterThan(0);
  const far = await widths();
  expect(far.held).toBeGreaterThanOrEqual(Math.floor(far.seen));
  expect(far.held).toBeLessThan(far.seen * 1.7);
  expect(far.height).toBeCloseTo(1700 / 2400, 2);

  // Close up it is sharp again, in the same place.
  await picture.click();
  await page.keyboard.press('Shift+2');
  await expect.poll(async () => (await widths()).held).toBeGreaterThan(far.held);
  await expect
    .poll(async () => {
      const { held, seen } = await widths();
      return held >= Math.floor(seen) && held < seen * 1.7;
    })
    .toBe(true);
  expect((await widths()).height).toBeCloseTo(far.height, 3);

  // The link to the file is to all of it, as it was stored.
  const media = await app.rpc('query', 'boards:media', { boardId });
  const whole = await page.request.get(new URL(media[name], page.url()).href);
  expect((await whole.body()).equals(photo)).toBe(true);
});
