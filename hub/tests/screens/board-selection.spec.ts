import type { Page } from '@playwright/test';
import { type App, expect, shot, test } from './app';

async function makeBoard(app: App, rows: [string, number, string][]) {
  const { workspaceId, projectId } = app.ids;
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
      await page.goto(app.url(app.routes.board.replace(app.ids.boardId, boardId)));
      const canvas = page.frameLocator('iframe[title^="Board:"]');
      await expect(canvas.locator('#viewport > .card')).toHaveCount(cards.length);
      await expect(page.locator('[data-board-preview]')).toBeHidden();
      return canvas;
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
