/* The home page in a real browser: its prints, what a person can do with them, and what it does without them. */
import type { Locator, Page } from '@playwright/test';
import { shot } from './app';
import { asked, expect, graphicsCard, test } from './home';
import type { Home } from './home/main';

// A small screen, so a runner with no graphics card draws the prints in time.
test.use({ viewport: { width: 390, height: 700 } });
test.use({
  launchOptions: [
    async ({ browserName }, use) => {
      const card = process.platform === 'darwin' ? 'metal' : 'swiftshader';
      await use({ args: browserName === 'chromium' ? [`--use-angle=${card}`, '--enable-unsafe-swiftshader'] : [] });
    },
    { scope: 'worker' },
  ],
});
// Each test has a page of its own and none of them uses the core.
test.describe.configure({ mode: 'parallel' });

const print = (page: Page, section: string) => page.locator(`#${section} .print`).first();
const hold = (page: Page) => page.getByRole('button', { name: 'Press and hold the fingerprint' });
const sun = (page: Page) => page.getByRole('slider', { name: 'Time of day' });
const middle = async (element: Locator) => {
  const box = (await element.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
const ready = (page: Page, section = 'hero') => expect(print(page, section)).toHaveAttribute('data-print', 'live');
/** Nothing has asked for a frame for a third of a second. */
const quiet = (page: Page) =>
  expect
    .poll(async () => {
      const before = await asked(page);
      await page.waitForTimeout(330);
      const { frames, draws } = await asked(page);
      return [frames - before.frames, draws - before.draws];
    })
    .toEqual([0, 0]);
const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('the first screen needs no script at all', async ({ browser, home }, testInfo) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 700 } });
  const plain = await context.newPage();
  await home.serve(plain);
  await plain.goto('https://home.test/');
  await expect(plain.getByRole('heading', { level: 1 })).toHaveText(/The centre of all your work/);
  await expect(plain.getByRole('link', { name: 'Start free' }).first()).toBeInViewport();
  await expect(plain.locator('#hero .print-still')).toBeVisible();
  // The words of the whole page can be read, the lit ones too.
  await expect(plain.locator('.say span').first()).toHaveCSS('--lit', '100%');
  await shot(plain, testInfo, 'home-no-script');
  await context.close();
});

test('it comes to life under the site’s own policy, and nothing moves by itself', async ({ home, page }, testInfo) => {
  await home.open();
  await ready(page);
  await shot(page, testInfo, 'home');
  for (const id of ['why', 'day', 'inside', 'teams', 'pricing', 'end']) {
    await page.locator(`#${id}`).scrollIntoViewIfNeeded();
    if (['day', 'teams', 'end'].includes(id)) await ready(page, id);
  }
  expect((await asked(page)).shift).toBe(0);
});

test('press and hold opens the page, letting go early does not, and Enter does', async ({ home, page }) => {
  await home.open();
  await ready(page);
  const { x, y } = await middle(hold(page));
  await page.mouse.move(x, y);
  await page.mouse.down();
  // Half of the ring is drawn.
  await expect
    .poll(() => page.locator('.tag .go').evaluate((ring) => parseFloat((ring as SVGElement).style.strokeDashoffset)))
    .toBeLessThan(0.6);
  await page.mouse.up();
  await expect
    .poll(() => page.locator('.tag .go').evaluate((ring) => parseFloat((ring as SVGElement).style.strokeDashoffset)))
    .toBe(1);
  expect(await page.evaluate(() => scrollY)).toBe(0);

  // The dive goes on past the empty sheet it ends in, to the words after it: all of them are on the screen.
  const dived = async () => {
    await expect.poll(() => page.locator('#why').evaluate((e) => Math.round(e.getBoundingClientRect().top))).toBe(-2);
    await expect(page.locator('.say')).toBeInViewport({ ratio: 1 });
  };
  await page.mouse.down();
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  await page.mouse.up();
  await dived();

  // The wheel takes over from the dive, even in its last moments. Firefox moves one screen at a time.
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -4000);
      return page.evaluate(() => scrollY);
    })
    .toBe(0);
  // Once the ring is empty again, it can be pressed again.
  await expect(page.locator('.tag .go')).toHaveCSS('visibility', 'hidden');
  await hold(page).focus();
  await page.keyboard.press('Enter');
  await dived();
});

test('the sun moves the day, by hand and from the keyboard', async ({ home, page }, testInfo) => {
  await home.open();
  await page.locator('.stage').scrollIntoViewIfNeeded();
  await ready(page, 'day');
  await expect(page.getByRole('button', { name: 'Pause the day' })).toBeVisible();
  const clock = page.locator('.clock time');

  const { x, y } = await middle(sun(page));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(388, y, { steps: 5 });
  await expect(clock).toHaveText('19:45');
  await expect(sun(page)).toHaveAttribute('aria-valuenow', '100');
  await expect(page.locator('.stage')).toHaveAttribute('data-late', 'true');
  await expect(page.getByText('8 new')).toBeVisible();
  await shot(page, testInfo, 'home-evening');
  await page.mouse.move(2, y, { steps: 5 });
  await page.mouse.up();
  await expect(clock).toHaveText('09:10');
  await expect(page.getByRole('button', { name: 'Play the day' })).toBeVisible();

  await sun(page).focus();
  await page.keyboard.press('PageUp');
  await expect(clock).toHaveText('10:14');
  await page.keyboard.press('ArrowRight');
  await expect(clock).toHaveText('10:26');
  await expect(sun(page)).toHaveAttribute('aria-valuetext', /^10:26\. \S+/);
  await page.keyboard.press('End');
  await expect(clock).toHaveText('19:45');
  await page.keyboard.press('Home');
  await expect(clock).toHaveText('09:10');
  await page.getByRole('button', { name: 'Play the day' }).click();
  await expect(clock).not.toHaveText('09:10');
});

test('a theme changes the page and its prints, and the rows glide to a new density', async ({
  home,
  page,
}, testInfo) => {
  await home.open();
  await ready(page);
  const themes = page.getByRole('radiogroup', { name: 'Theme' });
  await themes.getByRole('radio', { name: 'Cobalt' }).click();
  await expect(page.locator('.landing')).toHaveCSS('background-color', 'rgb(11, 15, 30)');
  await themes.getByRole('radio', { name: 'Moss' }).click();
  await page.getByRole('radio', { name: 'Compact' }).click();
  await expect(page.locator('.landing')).toHaveAttribute('data-density', 'compact');
  // The rows have their new height at once, and glide to their places.
  const row = page.locator('.running div').last();
  await expect(row).toHaveCSS('min-height', '36px');
  await expect.poll(() => row.evaluate((e) => e.getAnimations().length)).toBe(0);

  // The print behind the headline has turned too: green is the strongest of its light parts now.
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await ready(page);
  await shot(page, testInfo, 'home-moss');
});

test('one memory can be deleted and brought back, and every one fits its ridge', async ({
  browserName,
  home,
  page,
}, testInfo) => {
  await home.open({ on: true });
  const memory = page.locator('#memory');
  await memory.scrollIntoViewIfNeeded();
  const long = await memory.locator('text').evaluateAll((all) =>
    all.flatMap((text) => {
      const ridge = document.querySelector<SVGPathElement>(text.querySelector('textPath')!.getAttribute('href')!)!;
      const set = (text as SVGTextElement).getComputedTextLength();
      // Safari sets the same line up to 2.4% wider, and a letter whose middle is past the end of its ridge is not drawn.
      const spare = ridge.getTotalLength() - set * 1.024 + parseFloat(getComputedStyle(text).fontSize) * 0.27;
      return spare < 0 ? [`${text.textContent}: ${spare.toFixed(1)}`] : [];
    }),
  );
  // Safari leaves the space between letters out of what it measures, so there only the eye can tell.
  if (browserName !== 'webkit') expect(long).toEqual([]);
  const fact = memory.getByRole('button', { name: 'Test it on a phone' });
  await fact.focus();
  await page.keyboard.press('Enter');
  await memory.getByRole('button', { name: 'Delete it', exact: true }).click();
  await expect(memory.locator('.note')).toContainText('Deleted. No AI will read it again.');
  await expect(fact).toHaveAccessibleName('Test it on a phone. Deleted');
  await expect(fact.locator('text')).toHaveCSS('opacity', '0');
  await shot(page, testInfo, 'home-memory');
  await memory.getByRole('button', { name: 'Undo' }).click();
  await expect(fact.locator('text')).toHaveCSS('opacity', '1');
});

test('an AI asks before it deletes, and a rule that is off stops it', async ({ home, page }, testInfo) => {
  await home.open({ on: true });
  const control = page.locator('#control');
  await control.locator('.scene').scrollIntoViewIfNeeded();
  const card = control.locator('.ask');
  await expect(card).toContainText('Codex wants to delete “Old launch plan”.');
  await shot(page, testInfo, 'home-asks');
  const deleting = control.getByRole('radiogroup', { name: 'Delete' });
  await deleting.getByRole('radio', { name: 'Off' }).click();
  await expect(card).toContainText('Turned off for this AI');
  await deleting.getByRole('radio', { name: 'Ask me' }).click();
  await card.getByRole('button', { name: 'Always' }).click();
  await expect(deleting.getByRole('radio', { name: 'Allow' })).toBeChecked();
});

test('it draws nothing when there is nothing to see', async ({ home, page }) => {
  await home.open();
  await ready(page);
  await page.locator('.plans').scrollIntoViewIfNeeded();
  await quiet(page);
  // A sheet with a print that has settled asks for nothing either.
  await page.getByRole('radio', { name: 'One project' }).click();
  await ready(page, 'teams');
  await quiet(page);
  const settled = (await asked(page)).draws;
  // Back at the top it is drawn once for coming back and then again and again, until the tab is hidden.
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await expect.poll(async () => (await asked(page)).draws).toBeGreaterThan(settled + 2);
  const hide = (hidden: boolean) =>
    page.evaluate((now) => {
      Object.defineProperty(document, 'hidden', { value: now, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await hide(true);
  await quiet(page);
  const { draws } = await asked(page);
  await hide(false);
  await expect.poll(async () => (await asked(page)).draws).toBeGreaterThan(draws);
});

test('a lost graphics card leaves a still picture until it is back', async ({ home, page }, testInfo) => {
  await home.open();
  await ready(page);
  await graphicsCard(page, false);
  await expect(print(page, 'hero')).toHaveAttribute('data-print', 'still');
  await expect(page.locator('#hero .print-still')).toBeVisible();
  await expect(page.locator('#hero canvas')).toHaveCount(0);
  await shot(page, testInfo, 'home-card-lost');
  await graphicsCard(page, true);
  await ready(page);
  await expect(page.locator('#hero .print-still')).toBeHidden();
});

test('taking the page away 20 times gives everything back', async ({ home, page }) => {
  await home.open({ on: true });
  await ready(page);
  const act = (what: keyof Home) => page.evaluate((name) => (window as unknown as { home: Home }).home[name](), what);
  await act('unmount');
  await expect.poll(async () => (await asked(page)).held).toBe(0);
  const { listeners } = await asked(page);
  for (let i = 0; i < 20; i++) {
    await act('mount');
    await ready(page);
    await act('unmount');
  }
  await expect.poll(async () => (await asked(page)).held).toBe(0);
  const after = await asked(page);
  expect(after.contexts).toBeGreaterThanOrEqual(21);
  expect(after.listeners).toBe(listeners);
  await expect(page.locator('canvas')).toHaveCount(0);
  await quiet(page);
});

test('where a print is slow to make, a still picture stands in until the scrolling stops', async ({ home, page }) => {
  await page.addInitScript(() => {
    const now = performance.now.bind(performance);
    let stopped: number | null = null;
    performance.now = () => stopped ?? now();
    Object.assign(window, { stopped: () => stopped !== null, carryOn: () => (stopped = null) });
    // Here the graphics card takes 150 ms over everything it is asked to get ready. The page's clock stops when it has made the
    // first print, which it is asked about twice, so however slow this machine is, the scrolling has no pause in it.
    const gl = WebGL2RenderingContext.prototype;
    const { fenceSync, getSyncParameter } = gl;
    const fences: { sync: WebGLSync; at: number }[] = [];
    gl.fenceSync = function (...args) {
      const sync = fenceSync.apply(this, args)!;
      fences.push({ sync, at: performance.now() });
      return sync;
    };
    gl.getSyncParameter = function (sync, name) {
      const turn = fences.findIndex((f) => f.sync === sync);
      const state =
        performance.now() - fences[turn].at < 150 ? this.UNSIGNALED : getSyncParameter.call(this, sync, name);
      if (turn === 1 && state === this.SIGNALED) stopped = now();
      return state;
    };
  });
  await home.open();
  await ready(page);
  await page.waitForFunction(() => (window as unknown as { stopped: () => boolean }).stopped());
  await page.evaluate(async () => {
    const day = document.querySelector('#day .print')!;
    while (day.getBoundingClientRect().top > 100) {
      window.scrollBy({ top: 300, behavior: 'instant' });
      await new Promise(requestAnimationFrame);
    }
  });
  await expect(print(page, 'day')).toHaveAttribute('data-print', 'held');
  await expect(page.locator('#day .print-still').first()).toBeVisible();
  expect((await asked(page)).contexts).toBe(1);
  await page.evaluate(() => (window as unknown as { carryOn: () => void }).carryOn());
  await ready(page, 'day');
  await expect(page.locator('#day .print-still').first()).toBeHidden();
});

for (const [name, still] of [
  ['less motion', async (page: Page) => page.emulateMedia({ reducedMotion: 'reduce' })],
  [
    'no WebGL2',
    async (page: Page) =>
      page.addInitScript(() => {
        HTMLCanvasElement.prototype.getContext = () => null;
      }),
  ],
  [
    'less data',
    async (page: Page) =>
      page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { saveData: true } })),
  ],
] as const) {
  test(`with ${name}, the whole page works on still pictures`, async ({ home, page }, testInfo) => {
    await still(page);
    await home.open({ on: true });
    await expect(print(page, 'hero')).toHaveAttribute('data-print', 'still');
    await expect(page.locator('#hero .print-still')).toBeVisible();
    await shot(page, testInfo, `home-${name.replaceAll(' ', '-')}`);
    // There is nothing to dive into, so opening the print goes straight on.
    await hold(page).focus();
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('#why').evaluate((e) => e.getBoundingClientRect().top)).toBeLessThan(20);
    await sun(page).focus();
    await page.keyboard.press('End');
    await expect(page.locator('.clock time')).toHaveText('19:45');
    await expect(page.locator('#day .print-still[data-of="evening"]')).toHaveCSS('opacity', '1');
    await page.getByRole('radio', { name: 'My team' }).click();
    await expect(page.locator('#teams .print-still[data-of="team"]')).toHaveCSS('opacity', '1');
    await page.locator('#end').scrollIntoViewIfNeeded();
    await expect(page.locator('#end .print-still')).toBeVisible();
    await expect(page.locator('canvas')).toHaveCount(0);
    expect((await asked(page)).draws).toBe(0);
    if (name === 'less motion') await quiet(page);
  });
}

test('it fits every width, and type at twice the size', async ({ home, page }) => {
  await home.open({ on: true });
  await ready(page);
  for (const width of [320, 390, 600, 834, 901, 1100, 1240, 1440, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await sideways(page), `${width} wide`).toBe(0);
  }
  await page.addStyleTag({ content: 'html { font-size: 200% }' });
  for (const width of [390, 834, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await sideways(page), `${width} wide, type at 200%`).toBe(0);
  }
});

test('on a phone held sideways the words, the buttons and the hint each have their own place', async ({
  home,
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await home.open();
  await ready(page);
  const tag = page.locator('#hero .tag');
  await expect(tag).toHaveCSS('opacity', '1');
  await shot(page, testInfo, 'home-sideways');
  const hint = (await tag.boundingBox())!;
  for (const words of [page.getByRole('heading', { level: 1 }), page.locator('#hero .under')]) {
    await expect(words).toBeInViewport({ ratio: 1 });
    const box = (await words.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(hint.x);
  }
  for (const [width, height] of [
    [568, 320],
    [667, 375],
    [932, 430],
    [1180, 480],
  ]) {
    await page.setViewportSize({ width, height });
    expect(await sideways(page), `${width} wide`).toBe(0);
    await expect(page.locator('#hero .under')).toBeInViewport({ ratio: 1 });
    const bar = (await page.locator('.landing .bar').boundingBox())!;
    const title = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    expect(title.y, `${width} by ${height}: the headline is under the bar`).toBeGreaterThanOrEqual(
      bar.y + bar.height - 12,
    );
  }
});

test('the keyboard reaches every control, in order, with a ring that shows', async ({ home, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await home.open({ on: true });
  await expect(print(page, 'hero')).toHaveAttribute('data-print', 'still');
  const stops: string[] = [];
  const hidden: string[] = [];
  for (let i = 0; i < 120; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(async () => {
      const e = document.activeElement!;
      if (e === document.body) return null;
      const seen = () => {
        const { top, bottom, width, height } = e.getBoundingClientRect();
        return width > 0 && height > 0 && bottom > 0 && top < innerHeight;
      };
      // Safari scrolls to what has the focus on the next frame.
      for (let frame = 0; frame < 20 && !seen(); frame++) await new Promise(requestAnimationFrame);
      const ring = getComputedStyle(e.querySelector('.hit') ?? e);
      return {
        name: `${e.closest('header, section, footer')?.id || e.closest('header, footer')?.tagName}: ${e.getAttribute('aria-label') ?? e.textContent!.trim()}`,
        ring: ring.outlineStyle !== 'none' || (e.matches('g') && ring.stroke !== 'rgba(0, 0, 0, 0)'),
        seen: seen(),
      };
    });
    if (!stop) break;
    stops.push(stop.name);
    if (!stop.ring || !stop.seen) hidden.push(stop.name);
  }
  expect(hidden).toEqual([]);
  expect(stops.length).toBeGreaterThan(45);
  for (const name of [
    'hero: Press and hold the fingerprint to open KRNL OS',
    'day: Time of day',
    'memory: Test it on a phone',
    'pricing: One person more',
  ])
    expect(stops).toContain(name);
});

for (const input of ['mouse', 'finger', 'keyboard'] as const)
  test.describe(`by ${input}`, () => {
    test.use(input === 'finger' ? { hasTouch: true } : { viewport: { width: 1180, height: 760 } });

    test('every link and control works', async ({ browserName, home, page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.addInitScript(() => {
        const used = new Set<EventTarget | null>();
        const followed: string[] = [];
        const control = 'a, button, summary, [role=button], [role=slider]';
        for (const kind of ['click', 'focusin', 'pointerdown'])
          addEventListener(kind, (e) => used.add((e.target as Element).closest(control)));
        // A link out of the page is noted and not followed.
        addEventListener('click', (e) => {
          const link = (e.target as Element).closest('a');
          if (!link || e.defaultPrevented) return;
          followed.push(link.getAttribute('href')!);
          if (!link.hash) e.preventDefault();
        });
        const missed = () =>
          [...document.querySelectorAll(control)]
            .filter((e) => !used.has(e) && e.checkVisibility({ visibilityProperty: true }))
            .map((e) => e.getAttribute('aria-label') ?? e.textContent);
        Object.assign(window, { followed, missed });
      });
      await home.open({ on: true });
      await expect(print(page, 'hero')).toHaveAttribute('data-print', 'still');
      const touch = input === 'finger' && browserName === 'chromium' && (await page.context().newCDPSession(page));

      const use = async (e: Locator) => {
        if (input === 'mouse') return e.click();
        if (input === 'finger') return e.tap();
        await e.focus();
        await page.keyboard.press('Enter');
      };
      /** One of a set. The keyboard goes to the picked one and then along with an arrow. */
      const pick = async (set: Locator, role: 'radio' | 'tab', i: number) => {
        const one = set.getByRole(role).nth(i);
        const picked = `[aria-${role === 'tab' ? 'selected' : 'checked'}=true]`;
        if (input !== 'keyboard') await use(one);
        else {
          await set.locator(picked).focus();
          while (!(await one.and(page.locator(picked)).count())) await page.keyboard.press('ArrowRight');
          await expect(one).toBeFocused();
        }
        await expect(one.and(page.locator(picked))).toHaveCount(1);
      };
      const each = async (set: Locator, role: 'radio' | 'tab') => {
        for (let i = 0; i < (await set.getByRole(role).count()); i++) await pick(set, role, i);
      };
      const set = (name: string) => page.getByRole('radiogroup', { name });

      const links = await page.getByRole('link').all();
      expect(links.length).toBeGreaterThan(15);
      for (const link of links) {
        const href = (await link.getAttribute('href'))!;
        // The bar moves out of the way on the way down.
        await page.evaluate(() => scrollTo(0, 0));
        await use(link);
        expect(await page.evaluate(() => (window as unknown as { followed: string[] }).followed.pop())).toBe(href);
        if (href.startsWith('#')) await expect(page.locator(href)).toBeInViewport();
      }

      await page.evaluate(() => scrollTo(0, 0));
      if (touch) {
        const { x, y } = await middle(hold(page));
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await expect(page.locator('#why')).toBeInViewport({ ratio: 0.9 });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.evaluate(() => scrollTo(0, 0));
      }
      await use(hold(page));
      await expect.poll(() => page.locator('#why').evaluate((e) => e.getBoundingClientRect().top)).toBeLessThan(20);

      const clock = page.locator('.clock time');
      await sun(page).scrollIntoViewIfNeeded();
      const { x, y } = await middle(sun(page));
      if (input === 'keyboard') {
        await sun(page).focus();
        await page.keyboard.press('End');
      } else if (input === 'mouse') {
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(1170, y);
        await page.mouse.up();
      } else if (touch) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        for (const to of [x + 20, x + 60, 388])
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: to, y }] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else await use(sun(page));
      if (input !== 'finger' || touch) await expect(clock).toHaveText('19:45');
      await use(page.getByRole('button', { name: 'Play the day' }));
      await use(page.getByRole('button', { name: 'Pause the day' }));
      await expect(page.getByRole('button', { name: 'Play the day' })).toBeVisible();

      const app = page.locator('.app');
      const press = (name: string) => use(app.getByRole('button', { name, exact: true }));
      const says = (words: string) => expect(app.getByRole('heading', { level: 3 }).first()).toHaveText(words);
      const sizes = 'Which sizes should we export?';
      const launch = 'Can you check the launch page?';
      await says('Three things need you.');
      await press('No: Claude wants to delete “Old launch plan” forever');
      await expect(app.getByRole('status')).toHaveText('Claude left it alone.');
      await says('Two things need you.');
      await expect(app.getByRole('button', { name: `1x and 2x: ${sizes}` })).toBeFocused();
      await press(`All three: ${sizes}`);
      await press(`Not yet: ${launch}`);
      await says('Nothing needs you.');
      await press('Start again');
      await says('Three things need you.');
      const index = app.locator('.index');
      const back = app.locator('.back');
      await pick(app.getByRole('tablist'), 'tab', 1);
      for (const answer of ['Always allow this', '1x and 2x', 'Looks good']) {
        // On a phone the next one opens where the last one was.
        if (await index.isVisible()) await use(index.getByRole('button').first());
        await press(answer);
      }
      await expect(index).not.toContainText('Waiting on you');
      const openEach = async (tab: number) => {
        await pick(app.getByRole('tablist'), 'tab', tab);
        for (const row of await index.getByRole('button').all()) {
          await use(row);
          // A phone shows what was opened instead of the list, with a way back to it.
          if (await back.isVisible()) {
            await expect(back).toBeFocused();
            await use(back);
            await expect(row).toBeFocused();
          }
          await expect(row).toHaveAttribute('aria-current', 'true');
        }
      };
      for (let i = 5; i >= 0; i--) await openEach(i);
      await press('Start again');
      await openEach(5);
      await each(set('Theme'), 'radio');
      await each(set('Density'), 'radio');

      const memory = page.locator('#memory');
      for (const fact of await memory.locator('g[role=button]').all()) {
        if (input === 'keyboard') await use(fact);
        else {
          const at = await fact.locator('.hit').evaluate((line: SVGPathElement) => {
            line.scrollIntoView({ block: 'center' });
            const { x, y } = line.getPointAtLength(line.getTotalLength() / 2).matrixTransform(line.getScreenCTM()!);
            return [x, y] as const;
          });
          await (input === 'mouse' ? page.mouse.click(...at) : page.touchscreen.tap(...at));
        }
        await expect(fact).toHaveAttribute('aria-pressed', 'true');
        await expect(memory.locator('.note b')).toHaveText((await fact.locator('text').textContent())!);
      }
      for (const [name, said] of [
        ['Delete it', 'Deleted. No AI will read it again.'],
        ['Undo', 'About you'],
        ['Still true', 'Checked by you just now.'],
      ]) {
        await use(memory.getByRole('button', { name, exact: true }));
        await expect(memory.locator('.note')).toContainText(said);
      }

      const control = page.locator('#control');
      await each(set('Your AIs'), 'radio');
      const rules = await control.getByRole('list').getByRole('radiogroup').all();
      expect(rules.length).toBe(6);
      for (const [i, rule] of rules.entries()) {
        await each(rule, 'radio');
        await pick(rule, 'radio', 1);
        const [answer, said] = [
          ['Allow once', 'You allowed it once'],
          ['Always', 'Always allowed from now on'],
          ['No', 'You said no'],
        ][i % 3];
        await use(control.locator('.ask').getByRole('button', { name: answer, exact: true }));
        await expect(control.locator('.ask')).toContainText(said);
      }

      await each(set('Who is in it'), 'radio');
      await each(set('What they can do'), 'radio');
      await use(page.getByRole('button', { name: 'One person more' }));
      await expect(page.locator('.plans')).toContainText('4 people');
      await use(page.getByRole('button', { name: 'One person fewer' }));
      await expect(page.locator('.plans')).toContainText('3 people');
      for (const question of await page.locator('details').all()) {
        await use(question.locator('summary'));
        await expect(question).toHaveAttribute('open', '');
      }

      // That was all of them, and there is nothing to fill in. These came back as new buttons after they were used.
      for (const again of await page.locator('.answer button, .note button').all()) await again.focus();
      expect(await page.evaluate(() => (window as unknown as { missed: () => string[] }).missed())).toEqual([]);
      await expect(page.locator('form, input, select, textarea')).toHaveCount(0);
    });
  });
