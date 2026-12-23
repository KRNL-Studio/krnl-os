/**
 * Motion follows the tokens (docs/design/kernel-ui-spec.md 2.12), read from computed styles in a real browser on the
 * primitives gallery (`npm run test:e2e`, which serves `npm run preview:design`):
 * - a hover fill arrives at once and leaves over --dur-fast on rows and buttons, and nothing presses with a move;
 * - a menu enters over --dur-base on --ease-out and transitions nothing (no `transition: all`).
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';

const EASE_STANDARD = 'cubic-bezier(0.4, 0, 0.2, 1)';
const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)';

const motion = (el: Locator) =>
  el.evaluate((node) => {
    const s = getComputedStyle(node);
    return {
      property: s.transitionProperty,
      duration: s.transitionDuration,
      timing: s.transitionTimingFunction,
      animation: s.animationDuration,
      animationTiming: s.animationTimingFunction,
    };
  });

async function gallery(page: Page) {
  await page.goto('/preview/gallery/?theme=dark');
  await page.locator('[data-slot="list-row"]').first().waitFor();
}

test('a row fills at once on hover and fades out over --dur-fast', async ({ page }) => {
  await gallery(page);
  const row = page.locator('[data-gallery="list-row"] [data-slot="list-row"]').nth(3);
  const rest = await motion(row);
  expect(rest.property).not.toBe('all');
  expect(rest.duration).toBe('0.1s');
  expect(rest.timing).toBe(EASE_STANDARD);
  await row.hover();
  expect((await motion(row)).duration).toBe('0s');
});

test('a button fills at once on hover and fades out over --dur-fast', async ({ page }) => {
  await gallery(page);
  const button = page.locator('[data-gallery="button"] [data-slot="button"][data-variant="ghost"]').first();
  const rest = await motion(button);
  expect(rest.property).not.toBe('all');
  expect(rest.duration).toBe('0.1s');
  await button.hover();
  expect((await motion(button)).duration).toBe('0s');
  // A press fills; it never moves the button.
  await page.mouse.down();
  expect(await button.evaluate((n) => getComputedStyle(n).translate)).toBe('none');
  await page.mouse.up();
});

test('a menu enters over --dur-base on --ease-out and transitions nothing', async ({ page }) => {
  await gallery(page);
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  const menu = page.locator('[data-slot="dropdown-menu-content"]');
  await menu.waitFor();
  const m = await motion(menu);
  expect(m.animation).toBe('0.15s');
  expect(m.animationTiming).toBe(EASE_OUT);
  expect(m.property).toBe('none');
});

test('reduced motion stops repeating animations and clears delays', async ({ page }) => {
  await gallery(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const button = page.getByRole('button', { name: 'Creating project' });
  await expect(button.locator('.lucide-hourglass')).toBeVisible();
  await expect(button.locator('.animate-spin')).toBeHidden();
  await page.evaluate(() => {
    // Also exercise the global clamp on an animation without its own still state.
    const loop = document.createElement('span');
    loop.style.animation = 'spin 1s 2s infinite';
    loop.id = 'loop';
    document.body.append(loop);
    for (const name of ['animate-spin', 'animate-pulse', 'animate-caret-blink']) {
      const probe = document.createElement('span');
      probe.className = name;
      probe.style.animationDelay = '1s';
      document.body.append(probe);
    }
  });
  expect(
    await page.evaluate(
      () =>
        document
          .getAnimations()
          .filter((a) => a.playState === 'running' && a.effect?.getTiming().iterations === Infinity).length,
    ),
  ).toBe(0);
  await expect(page.locator('#loop')).toHaveCSS('animation-delay', '0s');
  await expect(page.locator('#loop')).toHaveCSS('animation-iteration-count', '1');
  for (const name of ['animate-spin', 'animate-pulse', 'animate-caret-blink']) {
    const probe = page.locator('.' + name).last();
    await expect(probe).toHaveCSS('animation-delay', '0s');
    await expect(probe).toHaveCSS('opacity', '1');
  }
});

test('Tab draws an inset ring on a phone menu item', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/preview/gallery/?only=context-menu');
  await page.getByRole('button', { name: 'Open as a phone sheet' }).click();
  await page.getByRole('menu', { name: 'Actions' }).waitFor();
  await page.keyboard.press('Tab');
  const row = page.locator('.menu-sheet-row:focus-visible');
  await expect(row).toHaveCSS('outline-style', 'solid');
  await expect(row).toHaveCSS('outline-width', '2px');
  await expect(row).toHaveCSS('outline-offset', '-2px');
});

const issues = (page: Page) => page.getByRole('group', { name: 'Issues' }).getByRole('listitem');

test('Command K on a phone fills the viewport', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/w/ws1/p/p_vale/issues');
  await issues(page).first().waitFor();
  await page.keyboard.press('Control+k');
  const dialog = page.locator('[data-slot="finder"]');
  await expect.poll(() => dialog.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
});

for (const width of [390, 680, 1024]) {
  test(`a toast clears the selection bar once at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/w/ws1/p/p_vale/issues');
    const row = issues(page).first();
    if (width < 768) {
      // A phone has no tick boxes until someone asks to choose, from the menu of a row.
      await row.getByRole('link').click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Select' }).click();
    } else {
      // The box takes the place of the status only while the row is pointed at.
      await row.hover();
      await row.getByRole('checkbox').click();
    }
    const bar = page.getByRole('toolbar', { name: 'Selected issues' });
    await expect(bar).toBeVisible();
    await page.evaluate(() =>
      window.dispatchEvent(
        new CustomEvent('krnl-app-notice', {
          detail: { kind: 'error', text: 'Could not open the link.' },
        }),
      ),
    );
    const toast = page.locator('section[aria-live][data-react-aria-top-layer] [data-sonner-toast]');
    await expect(toast).toBeVisible();
    await expect
      .poll(async () => {
        const top = await bar.evaluate((el) => el.getBoundingClientRect().top);
        const bottom = await toast.evaluate((el) => el.getBoundingClientRect().bottom);
        return Math.floor(top - bottom);
      })
      .toBe(8);
  });
}

test('the canvas and its standalone example widget respect reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setContent('<i style="animation: test 1s 2s infinite"></i>');
  await page.addStyleTag({ path: 'public/canvas/chrome.css' });
  await expect(page.locator('i')).toHaveCSS('animation-iteration-count', '1');
  await expect(page.locator('i')).toHaveCSS('animation-delay', '0s');
  const source = readFileSync('public/canvas/app.js', 'utf8');
  const widget = source.match(/const html = `(<!doctype html>[^\x60]+@keyframes go[^\x60]+)`/);
  expect(widget).toBeTruthy();
  await page.setContent(widget![1]);
  await expect(page.locator('.bar i')).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.bar i')).toHaveCSS('width', '110px');
});
