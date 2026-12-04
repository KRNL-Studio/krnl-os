/**
 * Motion follows the tokens (docs/design/kernel-ui-spec.md 2.12), read from computed styles in a real browser on the
 * primitives gallery (`npm run test:e2e`, which serves `npm run preview:design`):
 * - a hover fill arrives at once and leaves over --dur-fast on rows and buttons, and nothing presses with a move;
 * - a menu enters over --dur-base on --ease-out and transitions nothing (no `transition: all`).
 */
import { expect, test, type Locator } from '@playwright/test';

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

test.beforeEach(async ({ page }) => {
  await page.goto('/preview/gallery/?theme=dark');
  await page.locator('[data-slot="list-row"]').first().waitFor();
});

test('a row fills at once on hover and fades out over --dur-fast', async ({ page }) => {
  const row = page.locator('[data-gallery="list-row"] [data-slot="list-row"]').nth(3);
  const rest = await motion(row);
  expect(rest.property).not.toBe('all');
  expect(rest.duration).toBe('0.1s');
  expect(rest.timing).toBe(EASE_STANDARD);
  await row.hover();
  expect((await motion(row)).duration).toBe('0s');
});

test('a button fills at once on hover and fades out over --dur-fast', async ({ page }) => {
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
  await page.getByRole('button', { name: 'Actions', exact: true }).click();
  const menu = page.locator('[data-slot="dropdown-menu-content"]');
  await menu.waitFor();
  const m = await motion(menu);
  expect(m.animation).toBe('0.15s');
  expect(m.animationTiming).toBe(EASE_OUT);
  expect(m.property).toBe('none');
});
