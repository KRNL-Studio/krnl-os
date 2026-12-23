// Isolated canvas interaction checks. All browser requests are intercepted; no server or credentials.
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, expect } from '@playwright/test';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hub = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const temp = await mkdtemp('/tmp/atlas-relations-canvas-');
let browser;
try {
  await build({
    configFile: false,
    root: hub,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: [
        { find: '@', replacement: path.join(hub, 'src') },
        { find: /^convex\/react$/, replacement: path.join(hub, 'src/backend/react.tsx') },
      ],
    },
    build: {
      outDir: temp,
      emptyOutDir: true,
      rollupOptions: { input: path.join(hub, 'tests/database-browser/canvas.html') },
    },
    logLevel: 'warn',
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errors = [];
  const queries = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    window.drawn = [];
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      window.drawn.push({ text, color: this.fillStyle });
      return original.call(this, text, ...args);
    };
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/rpc') {
      const { calls } = route.request().postDataJSON();
      const results = calls.map((call) => {
        if (call.path !== 'databaseRelations:pick') throw new Error(`Unexpected query ${call.path}`);
        queries.push(call.args);
        const names = ['Acme', 'Bee', 'Cobalt', 'Delta', 'Echo'];
        const rows = names
          .map((title, i) => ({ id: `target-${i}`, title }))
          .filter((r) => r.title.toLowerCase().includes(call.args.search.toLowerCase()));
        return {
          status: 'success',
          value: {
            rows: call.args.cursor ? rows.slice(4) : rows.slice(0, 4),
            cursor: !call.args.cursor && rows.length > 4 ? 'next' : null,
          },
        };
      });
      return route.fulfill({ json: { results } });
    }
    const asset = url.pathname.startsWith('/assets/')
      ? path.join(temp, url.pathname)
      : path.join(temp, 'tests/database-browser/canvas.html');
    return route.fulfill({
      body: await readFile(asset),
      contentType: asset.endsWith('.js')
        ? 'text/javascript'
        : asset.endsWith('.css')
          ? 'text/css'
          : asset.endsWith('.woff2')
            ? 'font/woff2'
            : 'text/html',
    });
  });
  await page.goto('http://atlas.test/canvas');
  const surface = page.locator('.db-grid-canvas[data-first-row]');
  await expect(surface).toBeVisible();
  const grid = page.getByRole('treegrid', { name: 'Database table' });
  await grid.focus();
  await page.keyboard.press('Enter');
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  await expect(name).toBeFocused();
  await name.fill('Renamed');
  await page.keyboard.press('Enter');
  await expect(grid).toBeFocused();
  await expect(page.locator('#last-edit')).toHaveText('{"rowId":"source-0","values":{"title":"Renamed"}}');
  await page.keyboard.press('Enter');
  await expect(name).toBeFocused();
  await name.fill('Discard this');
  await page.keyboard.press('Escape');
  await expect(grid).toBeFocused();
  await expect(page.locator('[data-cell="0:0"]')).toContainText('Renamed');
  await expect(page.locator('#last-edit')).toHaveText('{"rowId":"source-0","values":{"title":"Renamed"}}');
  await page.reload();
  await expect(surface).toBeVisible();
  await expect(page.getByRole('gridcell', { name: 'Error: Division by zero' })).toHaveAttribute('aria-invalid', 'true');
  expect(await page.evaluate(() => window.drawn.some((r) => r.text === 'Acme'))).toBe(true);
  expect(await page.evaluate(() => window.drawn.some((r) => r.text === '1 restricted'))).toBe(true);
  expect(await page.evaluate(() => window.drawn.some((r) => r.text.startsWith('Error: Division by zero')))).toBe(true);
  expect(await page.getByRole('treegrid').textContent()).not.toContain('private-id');
  const clickChip = async (row, kind) => {
    const chip = await page.evaluate(({ row, kind }) => window.canvasQA.chips(row).find((c) => c.kind === kind), {
      row,
      kind,
    });
    expect(chip).toBeTruthy();
    const box = await surface.boundingBox();
    const rowHeight = await page.evaluate(() => window.canvasQA.rowHeight);
    await page.mouse.click(box.x + 240 + chip.left + chip.width / 2, box.y + (row + 0.5) * rowHeight);
  };
  await clickChip(1, 'link');
  await expect(page.locator('#location')).toHaveText('/rows/target-0');
  await clickChip(2, 'more');
  await expect(page.getByRole('textbox', { name: 'Search related rows' })).toBeVisible();
  await page.getByRole('button', { name: 'Next rows', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Echo' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Search related rows' }).fill('Bee');
  await page.getByRole('checkbox', { name: 'Bee' }).uncheck();
  await expect(page.locator('#last-edit')).toContainText('source-2');
  await expect(page.locator('#last-edit')).toContainText('target-3');
  expect(JSON.parse(await page.locator('#last-edit').textContent()).values.rel).not.toContain('target-1');
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await grid.focus();
  await grid.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Search related rows' })).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await grid.focus();
  await grid.press('ArrowRight');
  await expect(page.locator('[data-cell="2:2"] .db-cell-edit')).toHaveCount(0);
  await grid.press('ArrowUp');
  await grid.press('ArrowUp');
  await expect(page.locator('[data-cell="0:2"]')).toHaveText('Error: Division by zero');
  await expect(page.locator('[data-cell="0:2"]')).toHaveAttribute('aria-invalid', 'true');
  await grid.press('ArrowDown');
  await grid.press('ArrowDown');
  await grid.press('ArrowLeft');
  await page.getByRole('button', { name: 'Toggle editing' }).click();
  const queryCount = queries.length;
  await grid.focus();
  await grid.press('Enter');
  await expect(page.getByRole('link', { name: 'Delta', exact: true }).last()).toBeVisible();
  expect(queries.length).toBe(queryCount);
  await page.getByRole('link', { name: 'Delta', exact: true }).last().focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#location')).toHaveText('/rows/target-3');
  await page.keyboard.press('Escape');
  await grid.focus();
  await grid.press('Control+Enter');
  await expect(page.locator('#opened')).toHaveText('source-2');
  await grid.press('ArrowRight');
  await expect(page.locator('[data-cell="2:2"] .db-cell-edit')).toHaveCount(0);
  // Keep relations/errors accessible when the same canvas renders parent context and nested rows.
  await page.getByRole('button', { name: 'Enable hierarchy' }).click();
  const tree = page.getByRole('treegrid');
  await expect(page.locator('[role="gridcell"][id$="-source-1-title"]').locator('..')).toHaveAttribute(
    'aria-level',
    '2',
  );
  await expect(page.locator('[role="gridcell"][id$="-source-0-title"]')).toContainText('parent context');
  const box = await surface.boundingBox();
  await page.mouse.click(box.x + 100, box.y + 18);
  await expect(page.locator('[data-cell="0:0"]')).toContainText('parent context');
  await tree.focus();
  await tree.press('ArrowLeft');
  await expect(page.locator('[role="gridcell"][id$="-source-1-title"]')).toHaveCount(0);
  await tree.press('ArrowRight');
  await expect(page.locator('[role="gridcell"][id$="-source-1-title"]').locator('..')).toHaveAttribute(
    'aria-level',
    '2',
  );
  await tree.press('ArrowRight');
  await expect(page.locator('[data-cell="0:1"]')).toContainText('1 restricted');
  await expect(page.locator('[data-cell="0:1"] a').first()).toHaveAttribute('href', '/rows/target-0');
  await tree.press('ArrowRight');
  await expect(page.locator('[data-cell="0:2"]')).toHaveText('Error: Division by zero');
  await expect(page.locator('[data-cell="0:2"]')).toHaveAttribute('aria-invalid', 'true');
  expect(await tree.textContent()).not.toContain('private-id');
  await page.getByRole('button', { name: 'Toggle editing' }).click();
  await page.mouse.click(box.x + 100, box.y + 18);
  const parent = page.locator('[data-cell="0:0"]').locator('..');
  await expect(parent).toHaveAttribute('aria-expanded', 'true');
  await surface.dispatchEvent('dblclick', { clientX: box.x + 100, clientY: box.y + 18 });
  await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
  await expect(parent).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await clickChip(1, 'link');
  await expect(page.locator('#location')).toHaveText('/rows/target-0');
  await page.screenshot({ path: '/tmp/atlas-relations-canvas.png' });
  // Painting the last row never grows the canvas past the rows or cuts off the bottom.
  await tree.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  const ends = () =>
    page.evaluate(() => {
      const canvas = document.querySelector('.db-grid-canvas');
      return { canvas: Math.round(canvas.getBoundingClientRect().bottom), rows: Math.round(canvas.parentElement.getBoundingClientRect().bottom) };
    });
  await expect.poll(async () => { const e = await ends(); return e.canvas - e.rows; }).toBe(0);
  const settled = await ends();
  await expect(surface).toHaveAttribute('data-last-row', '100');
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await ends()).toEqual(settled);
  // A phone offers the same table and cards. Only the cards near the screen are mounted.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(surface).toBeVisible();
  await page.getByRole('button', { name: 'Cards', exact: true }).click();
  const cards = page.getByRole('list', { name: 'Database rows' });
  await expect(cards).toBeVisible();
  await expect(page.locator('.db-grid-canvas')).toHaveCount(0);
  await expect(cards.getByRole('listitem').first()).toContainText('Lead 0');
  await expect(cards.getByRole('listitem').first()).toContainText('Error: Division by zero');
  expect(await cards.getByRole('listitem').count()).toBeLessThan(20);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(errors).toEqual([]);
  console.log(
    'Canvas integration passed: title editing by keyboard and double-click, painted chips/errors, linked-row navigation, paged/searchable edits, keyboard/viewer access, read-only formulas, nested collapse/context with relation links/errors, the last row, and the phone card list.',
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
