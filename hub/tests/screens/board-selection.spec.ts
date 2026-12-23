import type { Page } from '@playwright/test';
import { type App, expect, shot, test } from './app';

// A project of their own, so that these canvases push nothing in Launch off the first screen of its Docs.
let own: Promise<string> | undefined;

async function makeBoard(app: App, rows: [string, number, string][]) {
  const { workspaceId } = app.ids;
  const projectId = await (own ??= app.rpc('mutation', 'projects:create', { workspaceId, name: 'Canvases' }));
  const name = `Launch notes ${app.stamp}`;
  const cards = rows.map(([id, y, text]) => ({
    id,
    x: 0,
    y,
    width: { mode: 'fixed', value: 380 },
    height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: 'p' + id, kind: 'text', text }],
    children: [],
  }));
  const board = JSON.stringify({ id: 'launch', name, cards, arrows: [], links: [], flow: false });
  const boardId = await app.rpc('mutation', 'boards:create', { workspaceId, projectId, name, board });
  return {
    async open(page: Page) {
      await page.goto(app.url(app.routes.board.replace(app.ids.projectId, projectId).replace(app.ids.boardId, boardId)));
      const canvas = page.frameLocator('iframe[title^="Canvas:"]');
      await expect(canvas.locator('#viewport > .card')).toHaveCount(cards.length);
      await expect(page.locator('[data-board-preview]')).toBeHidden();
      return canvas;
    },
    async snapshot() {
      return JSON.parse((await app.rpc('query', 'boards:load', { boardId })).board);
    },
  };
}

test('moving another card in a second window keeps the draft link and focus', async ({ page, app }, testInfo) => {
  const board = await makeBoard(app, [
    ['note', 0, 'Launch notes'],
    ['link', 290, 'Project folder'],
  ]);
  const second = await page.context().newPage();
  const viewport = { width: 1200, height: 725 };
  await Promise.all([page.setViewportSize(viewport), second.setViewportSize(viewport)]);
  const [first, other] = await Promise.all([board.open(page), board.open(second)]);
  const upper = first.locator('#viewport [data-c="note"]');
  const lower = first.locator('#viewport [data-c="link"]');
  await other.locator('#viewport [data-c="note"]').click({ position: { x: 13, y: 13 } });
  await lower.click({ position: { x: 13, y: 13 } });
  await first.getByRole('button', { name: 'Open the inspector' }).click();
  await first.getByLabel('Add a part').selectOption('link');
  await expect(lower.locator('.adder.up')).toBeVisible();
  await expect(other.getByRole('textbox', { name: 'Link address' })).toBeVisible();

  const input = lower.getByRole('textbox', { name: 'Link address' });
  const address = 'https://example.org/plan';
  await input.click();
  await page.keyboard.type(address);
  await expect(input).toHaveValue(address);
  await shot(page, testInfo, 'draft-before');
  await second.keyboard.press('Shift+ArrowRight');
  await expect(upper).toHaveCSS('left', '26px');
  await shot(page, testInfo, 'draft-after');
  await expect(input).toHaveValue(address);
  await expect(input).toBeFocused();
  await second.close();
});

test('dragging a connector through the add row reaches the card above', async ({ page, app }, testInfo) => {
  await page.setViewportSize({ width: 1200, height: 725 });
  const board = await makeBoard(app, [
    ['top', 0, 'Review launch plans'],
    ['target', 285, 'Send the report'],
    ['source', 350, 'Make the charts'],
  ]);
  const canvas = await board.open(page);
  const source = canvas.locator('#viewport [data-c="source"]');
  const target = canvas.locator('#viewport [data-c="target"]');
  // Fit leaves room for the add row under the last card. Further down, the tool bar is in its way and it goes above.
  await canvas.locator('#stage').hover({ position: { x: 60, y: 200 } });
  await page.mouse.wheel(0, -45);
  await source.click({ position: { x: 15, y: 15 } });
  await expect(source.locator('.adder.up')).toBeVisible();
  const dot = source.locator('[data-dot="n"]');
  const { x, y, width, height } = (await target.boundingBox())!;
  await dot.hover();
  await page.mouse.down();
  await page.mouse.move(x + width / 2, y + height / 2, { steps: 10 });
  await shot(page, testInfo, 'connector-drag');
  const highlighted = await target.evaluate((el) => el.classList.contains('linkto'));
  await page.mouse.up();
  expect(highlighted).toBe(true);
  await expect(canvas.locator('#wires path.wire[data-arrow]')).toHaveCount(1);
  await expect(source.locator('.adder.up')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect
    .poll(async () => (await board.snapshot()).arrows)
    .toMatchObject([{ from: { cardId: 'source' }, to: { cardId: 'target' } }]);
  await shot(page, testInfo, 'connector-drop');
});

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 667, height: 375 } });

  test('the tap that selects a card presses nothing in the bar that opens under it', async ({ page, app }) => {
    const board = await makeBoard(app, [['note', 0, 'Launch notes']]);
    const canvas = await board.open(page);
    // The bar is drawn in the next frame, and the browser sends its click once the finger is up. On a busy phone the
    // frame comes first. Here it always does.
    await canvas.locator('body').evaluate(() => {
      const later = window.requestAnimationFrame;
      let deep = 0;
      addEventListener(
        'pointerup',
        () => {
          window.requestAnimationFrame = (draw) => {
            if (deep) return later(draw);
            deep++;
            draw(performance.now());
            deep--;
            return 0;
          };
          setTimeout(() => (window.requestAnimationFrame = later));
        },
        true,
      );
      addEventListener(
        'click',
        (e) => (document.body.dataset.clicked = (e.target as Element).closest('button')?.ariaLabel ?? 'the board'),
        true,
      );
    });
    const words = canvas.getByText('Launch notes', { exact: true });
    const comment = canvas.getByRole('button', { name: 'Comment on this card' });
    await words.tap();
    await expect(comment).toBeVisible();
    // The click did land on a button of the bar, whichever one that is, so this is the case a person met.
    await expect(canvas.locator('body')).toHaveAttribute('data-clicked', /^(?!the board$)/);
    await expect(page.getByRole('textbox', { name: /comment/i })).toBeHidden();
    expect((await board.snapshot()).cards[0].chrome).toEqual({ background: true, border: true, fill: 'white' });
    await comment.tap();
    await expect(page.getByRole('textbox', { name: /comment/i })).toBeVisible();
  });
});

for (const viewport of [
  { width: 667, height: 375 },
  { width: 844, height: 390 },
  { width: 390, height: 844 },
])
  test.describe(`on a phone at ${viewport.width}px`, () => {
    test.use({ hasTouch: true, viewport });

    test('Duplicate and Delete stay in reach on a selected card', async ({ page, app }, testInfo) => {
      const board = await makeBoard(app, [['note', 0, 'Launch notes']]);
      const canvas = await board.open(page);
      await canvas.getByText('Launch notes', { exact: true }).tap();
      const bar = canvas.getByRole('toolbar', { name: 'Card' });
      await expect(bar).toBeVisible();
      await expect(canvas.locator('#zoomLabel')).toBeHidden();
      await expect
        .poll(() =>
          bar.evaluate((element) => {
            const bars = [element, ...element.ownerDocument.querySelectorAll('#tools, #status')].map((el) =>
              el.getBoundingClientRect(),
            );
            return bars.some((a, i) =>
              bars
                .slice(i + 1)
                .some((b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom),
            );
          }),
        )
        .toBe(false);
      const duplicate = bar.getByRole('button', { name: 'Duplicate card' });
      const remove = bar.getByRole('button', { name: 'Delete card' });
      await expect(duplicate).toBeInViewport({ ratio: 1 });
      await expect(remove).toBeInViewport({ ratio: 1 });
      // A button can fit inside the viewport and still be under the inspector toggle.
      for (const button of await bar.getByRole('button').all()) await button.tap({ trial: true });
      await shot(page, testInfo, 'landscape-selection');
      await remove.tap();
      await expect(canvas.locator('#viewport > .card')).toHaveCount(0);
      await expect.poll(async () => (await board.snapshot()).cards).toEqual([]);
      await shot(page, testInfo, 'landscape-deleted');
    });
  });
