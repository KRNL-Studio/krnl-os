import { expect, settle, test } from './app';

/* Safari and the Mac app keep a picture of each part that scrolls, of each part that is fixed, and of all that stands over either. One as
   large as the window is 20 MB on a sharp screen. These tests count what asks for one. The layers themselves are Safari's to give, and
   Chromium gives others. */

test.beforeEach(({ page }) =>
  // The app does as it does in Safari.
  page.addInitScript(() => {
    const asked = CSS.supports.bind(CSS);
    CSS.supports = ((name: string, value?: string) =>
      value === '-apple-system-body' ||
      (value === undefined ? asked(name) : asked(name, value))) as typeof CSS.supports;
  }),
);

test('no sheet that scrolls has paper of its own, and the paper under it is just what it would have', async ({
  page,
  app,
}) => {
  const { project, issues, chat, knowledge, history, settings } = app.routes;
  let papers = 0;
  for (const route of [project, issues, chat, knowledge, history, settings]) {
    await page.goto(app.url(route));
    await settle(page);
    const count = () =>
      page.evaluate(() => {
        const large = [...document.querySelectorAll('.living, .workspace-shell *')].filter((el) => {
          const { width, height } = el.getBoundingClientRect();
          return width * height > (innerWidth * innerHeight) / 4;
        });
        const beside = document.querySelector('main')!.getBoundingClientRect().left;
        const looks = (el: Element) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          const { backgroundColor, borderRadius } = getComputedStyle(el);
          return { box: [x, y, width, height].map(Math.round).join(' '), backgroundColor, borderRadius };
        };
        return {
          under: large.filter((el) => el.matches('.sheet-paper')).map(looks),
          own: large
            .filter(
              (el) =>
                /auto|scroll/.test(getComputedStyle(el).overflowY) &&
                !/, 0\)$/.test(getComputedStyle(el).backgroundColor),
            )
            .map(looks),
          fixed: large.filter((el) => getComputedStyle(el).position === 'fixed').length,
          // What is there of the narrow sidebar over the page, though nobody sees it.
          over: [...document.querySelectorAll('.rail:not([data-open]) *')].filter(
            (el) => el.getBoundingClientRect().right > beside,
          ).length,
        };
      });
    const { under, ...rest } = await count();
    expect(rest, route).toEqual({ own: [], fixed: 0, over: 0 });
    papers += under.length;
    await page.evaluate(() => document.documentElement.removeAttribute('data-paper-under'));
    expect((await count()).own, route).toEqual(under);
  }
  // Every one of them but the project's first page, whose sheet rises over its poster.
  expect(papers).toBe(5);
});

test('the open sidebar is drawn in one', async ({ page, app }) => {
  await page.goto(app.url(app.routes.project));
  await settle(page);
  // With the ground under its words apart from them, Safari puts the page between the two.
  await expect(page.locator('.rail-panel')).toHaveCSS('isolation', 'isolate');
});
