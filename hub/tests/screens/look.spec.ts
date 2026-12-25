import type { Page } from '@playwright/test';
import { expect, settle, shot, test } from './app';

// Every test signs in as the same person, so a look tried here stays on this device and does not reach the others' pages.
test.beforeEach(({ page }) =>
  page.addInitScript((mixed) => {
    if (!localStorage.getItem('atlas.theme.device.v2')) localStorage.setItem('atlas.theme.device.v2', mixed);
  }, JSON.stringify({ themeId: 'mixed', mode: 'mixed', density: 'regular' })),
);

/** Opens Make it yours from the menu under the person's name. */
async function tune(page: Page) {
  await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('button', { name: /: account and settings$/ }).click();
  await page.getByRole('menuitem', { name: 'Make it yours' }).click();
  const panel = page.getByRole('dialog', { name: 'Make it yours' });
  await expect(panel).toBeVisible();
  return panel;
}

/** The colour at the corner of the window, where nothing stands but the ground. */
const ground = 'getComputedStyle(document.documentElement).getPropertyValue("--sidebar").trim()';

test('Make it yours stands beside a page that stays in use, and shows every choice at once', async ({ page, app }, testInfo) => {
  await page.goto(app.url(`/w/${app.ids.workspaceId}/today`));
  await settle(page);
  const panel = await tune(page);
  const before = await page.evaluate<string>(ground);
  await panel.getByRole('radio', { name: 'Cobalt' }).click();
  // The press shows first, and the theme goes on after that frame.
  await expect.poll(() => page.evaluate<string>(ground)).not.toBe(before);
  await shot(page, testInfo, 'tune-cobalt');

  // The slider answers to the keyboard, step by step.
  const size = () => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--text-base')));
  const small = await size();
  const text = panel.getByRole('slider', { name: 'Text size' });
  await text.focus();
  await page.keyboard.press('ArrowRight');
  await expect.poll(size).toBeGreaterThan(small);
  await expect(text).toHaveAttribute('aria-valuetext', '106%');

  // The page behind keeps its links and the app its keys.
  await page.getByRole('link', { name: /^Inbox/ }).first().click();
  await expect(page).toHaveURL(/\/inbox/);
  await expect(panel).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog', { name: 'Find or do anything' })).toBeVisible();
  // Escape is for the window on top, and then for the panel.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Find or do anything' })).toBeHidden();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('on a phone it is a sheet that a swipe closes, and the page shows above it', async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.url(app.routes.settings + '/look'));
  await page.getByRole('button', { name: 'Make it yours' }).click();
  const panel = page.getByRole('dialog', { name: 'Make it yours' });
  await expect(panel).toBeVisible();
  await panel.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  const box = (await panel.boundingBox())!;
  expect(box.y).toBeGreaterThan(844 * 0.2);
  expect(box.y + box.height).toBeLessThanOrEqual(844);
  // It has no sidebar here, so no choice about one.
  await expect(panel.getByRole('radiogroup', { name: 'Sidebar' })).toHaveCount(0);
  await panel.evaluate((el) => {
    const touch = (y: number) => new Touch({ identifier: 1, target: el, clientX: 200, clientY: y });
    const y = el.getBoundingClientRect().top + 8;
    el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(y)], changedTouches: [touch(y)] }));
    el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, touches: [], changedTouches: [touch(y + 120)] }));
  });
  await expect(panel).toBeHidden();
});

test('the Tree and Path layouts reach every place without the tabs or the sidebar', async ({ app }, testInfo) => {
  const { page, rpc } = await app.newcomer();
  const space = async (name: string, project: string) => {
    const workspaceId = await rpc('mutation', 'workspaces:create', { name });
    return `/w/${workspaceId}/p/${await rpc('mutation', 'projects:create', { workspaceId, name: project })}`;
  };
  await space('Harbour', 'Cabins');
  const root = app.url(await space('Studio', 'Film'));
  await page.goto(root);
  await settle(page);
  const nav = page.getByRole('navigation', { name: 'Workspace navigation' });
  const tabs = page.locator('.cover').getByRole('navigation');
  const choose = async (layout: string) => {
    const panel = await tune(page);
    await panel.getByRole('radio', { name: layout }).click();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
  };
  await expect(tabs.getByRole('link', { name: 'Issues' })).toBeVisible();

  // Tree: the project's pages stand under its name, and nowhere twice.
  await choose('Tree');
  await expect(tabs.getByRole('link', { name: 'Issues' })).toHaveCount(0);
  await nav.getByRole('group', { name: / pages$/ }).getByRole('link', { name: 'Issues' }).click();
  await expect(page).toHaveURL(root + '/issues');
  await expect(nav.getByRole('group', { name: / pages$/ }).getByRole('link', { name: 'Issues' })).toHaveAttribute('aria-current', 'page');
  await shot(page, testInfo, 'layout-tree');
  // Folded to icons there is no room for them there, so the tabs are back.
  await page.keyboard.press('ControlOrMeta+\\');
  await expect(tabs.getByRole('link', { name: 'Issues' })).toBeVisible();

  // Path: one line says where you are, and opens the places beside it.
  await choose('Path');
  await expect(nav).toHaveClass(/path-bar/);
  await expect(tabs.getByRole('link', { name: 'Issues' })).toBeVisible();
  await shot(page, testInfo, 'layout-path');
  await nav.getByRole('button', { name: /Go somewhere else$/ }).click();
  // The projects of another workspace stand under its name.
  await expect(page.getByRole('menu').getByRole('group', { name: 'Harbour' }).getByRole('menuitem', { name: 'Cabins' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Docs' }).click();
  await expect(page).toHaveURL(/\/docs$/);
  await expect(nav.getByRole('button', { name: 'Docs. Go somewhere else' })).toBeVisible();
  // The page keeps to the room under the line.
  const box = (await page.locator('main').boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
});

test('the navigation is where it belongs before the server has answered, and a notice stands beside it', async ({ page, app }) => {
  await page.addInitScript(() => localStorage.setItem('atlas.look', JSON.stringify({ side: 'right' })));
  await page.goto(app.url(`/w/${app.ids.workspaceId}/today`));
  // The navigation is kept for the next start once it has stood here.
  await expect(page.locator('[data-slot="rail"]')).toBeVisible();
  await settle(page);
  await page.route('**/api/**', () => {});
  await page.reload();
  const rail = page.locator('.first-frame .rail');
  await expect(page.locator('.front')).toBeVisible();
  // The wait is drawn afresh once the sign-in is known, and there is nothing to measure in between.
  const width = page.viewportSize()!.width;
  const stands = async () => {
    const [nav, notice] = [await rail.boundingBox(), await page.locator('.front > .fixed').boundingBox()];
    return nav && notice && { end: nav.x + nav.width, notice: notice.x, between: nav.x - (notice.x + notice.width) };
  };
  await expect.poll(stands).toEqual({ end: width, notice: 0, between: 0 });
});

test('the empty sheet of a page is there before the server has answered, just where the page will lie', async ({ page, app }) => {
  await page.goto(app.url(app.routes.issues));
  await settle(page);
  const main = page.locator('main');
  const lies = await main.boundingBox();
  const paper = await main.evaluate((el) => getComputedStyle(el).backgroundColor);
  await page.route('**/api/**', () => {});
  // Whether each frame the browser draws has the sheet.
  await page.addInitScript(() => {
    const frames: boolean[] = ((window as unknown as { drawnFrames: boolean[] }).drawnFrames = []);
    const look = () => {
      frames.push(!!document.querySelector('.first-frame .first-sheet'));
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  await page.reload();
  await expect(page.locator('.front')).toBeVisible();
  const sheet = page.locator('.first-frame .first-sheet');
  // The wait is drawn afresh once the sign-in is known.
  await expect.poll(() => sheet.boundingBox()).toEqual(lies);
  await expect(sheet).toHaveCSS('background-color', paper);
  // A long wait has the mark on it.
  await expect(page.locator('.front-wait')).toHaveCSS('opacity', '1');
  const frames = await page.evaluate(() => (window as unknown as { drawnFrames: boolean[] }).drawnFrames);
  expect(frames.slice(frames.indexOf(true)), 'no frame lost the sheet').not.toContain(false);
});
