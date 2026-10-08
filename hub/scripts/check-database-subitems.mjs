// Production canvas interaction/ARIA checks with no HTTP server or external access.
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const hub = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const built = await build({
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
    write: false,
    rollupOptions: {
      input: path.join(hub, 'tests/database-browser/subitems.tsx'),
      output: { inlineDynamicImports: true },
    },
  },
  logLevel: 'warn',
});
const output = (Array.isArray(built) ? built[0] : built).output;
const css = output
  .filter((o) => o.type === 'asset' && o.fileName.endsWith('.css'))
  .map((o) => o.source)
  .join('\n');
const js = output
  .filter((o) => o.type === 'chunk')
  .map((o) => o.code)
  .join('\n');
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  await page.route('**/*', (route) => route.abort());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setContent(
    `<html lang="en"><head><title>Canvas sub-items check</title><style>${css}</style></head><body><div id="root"></div></body></html>`,
  );
  await page.evaluate(() => {
    window.painted = [];
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...args) {
      window.painted.push({ text, x, y, alpha: this.globalAlpha });
      if (window.painted.length > 20000) window.painted.splice(0, 10000);
      return fill.call(this, text, x, y, ...args);
    };
  });
  await page.addScriptTag({ content: js, type: 'module' });
  const grid = page.getByRole('treegrid');
  const canvas = page.locator('.db-grid-canvas');
  await expect(canvas).toHaveAttribute('data-visible-rows', /\d+/);
  const ready = async () => {
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(canvas).toHaveAttribute('data-visible-rows', /\d+/);
  };
  const reset = async (frozen = 1, editable = true) => {
    await page.evaluate(([f, e]) => window.subitemsQC.render(f, e), [frozen, editable]);
    await ready();
  };
  const click = async (row, x) => {
    const box = await canvas.boundingBox();
    await page.mouse.click(box.x + x, box.y + row * 44 + 22);
    await ready();
  };
  await expect(grid).toHaveAttribute('aria-rowcount', '-1');
  expect(
    await page
      .locator('[data-cell]')
      .locator('..')
      .locator('[role="gridcell"]')
      .evaluateAll((cells) => cells.map((c) => Number(c.getAttribute('aria-colindex')))),
  ).toEqual([1, 2, 3, 4, 5, 6, 7]);
  await expect(page.locator('[role="gridcell"][id$="-row1-title"]')).toHaveText('Child A');
  await expect(page.locator('[role="gridcell"][id$="-row1-title"]').locator('..')).toHaveAttribute('aria-level', '2');
  await expect(page.locator('[role="gridcell"][id$="-row2-title"]').locator('..')).toHaveAttribute('aria-level', '3');
  await expect(page.locator('[role="gridcell"][id$="-row0-title"]')).toContainText('parent context');
  expect(
    await page.evaluate(() => window.painted.some((p) => p.text === 'Parent A' && p.alpha === 0.65 && p.x === 34)),
  ).toBe(true);
  expect(
    await page.evaluate(() => window.painted.some((p) => p.text === 'Child A' && p.alpha === 1 && p.x === 54)),
  ).toBe(true);
  expect(await page.evaluate(() => window.painted.some((p) => p.text === 'Grandchild A' && p.x === 74))).toBe(true);
  await grid.focus();
  await grid.press('ArrowLeft');
  await expect(page.locator('[role="gridcell"][id$="-row1-title"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Expand sub-items' })).toBeVisible();
  await grid.press('ArrowRight');
  await expect(page.locator('[role="gridcell"][id$="-row1-title"]')).toHaveCount(1);
  // Enter still starts the title editor, with collapse and row controls present.
  await grid.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Name', exact: true })).toBeFocused();
  await page.getByRole('textbox', { name: 'Name', exact: true }).press('Escape');
  await grid.focus();
  await grid.press('ArrowDown');
  // Inactive rows are canvas pixels. Pointer hit testing expands/collapses them.
  await click(0, 22);
  await expect(page.locator('[role="gridcell"][id$="-row1-title"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand sub-items' }).click();
  await ready();
  await click(1, 100);
  await expect(grid).toHaveAttribute('aria-activedescendant', /-row1-title$/);
  await expect(page.getByRole('button', { name: 'Collapse sub-items' })).toHaveAttribute('aria-expanded', 'true');
  await grid.press('Shift+F10');
  await expect(page.getByRole('menuitem', { name: 'Add sub-item', exact: true })).toBeFocused();
  await page.getByRole('menuitem', { name: 'Move to top level' }).click();
  await page.waitForFunction(() => window.subitemsQC.calls.length > 0);
  expect(await page.evaluate(() => window.subitemsQC.calls.at(-1))).toEqual({
    path: 'databaseSubitems:setParent',
    args: { databaseId: 'database', rowId: 'row1', parentId: null },
  });
  await page.getByLabel('Row actions', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Add sub-item', exact: true }).click();
  expect(await page.evaluate(() => window.subitemsQC.calls.at(-1))).toEqual({
    path: 'databaseSubitems:add',
    args: { databaseId: 'database', rowId: 'row1' },
  });
  await page.getByLabel('Row actions', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive…', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Keep sub-items', exact: true }).click();
  expect(await page.evaluate(() => window.subitemsQC.calls.at(-1).args.edits[0])).toEqual({
    rowId: 'row1',
    values: {},
    archived: true,
    archiveChildren: false,
  });
  await page.getByLabel('Row actions', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive…', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Archive with sub-items', exact: true }).click();
  expect(await page.evaluate(() => window.subitemsQC.calls.at(-1).args.edits[0].archiveChildren)).toBe(true);
  await grid.press('Shift+F10');
  await page.getByRole('menuitem', { name: 'Add sub-item', exact: true }).press('Escape');
  await expect(page.getByLabel('Row actions', { exact: true })).toBeFocused();
  await expect(page.locator('[data-row-actions]')).toHaveAttribute('aria-expanded', 'false');
  // Menu glyph on an inactive canvas row opens the same keyboard-accessible menu.
  await click(3, 250);
  await expect(page.getByRole('menuitem', { name: 'Add sub-item', exact: true })).toBeFocused();
  await page.getByRole('menuitem', { name: 'Add sub-item', exact: true }).press('Escape');
  await grid.focus();
  await grid.press('Tab');
  expect(await page.evaluate(() => window.subitemsQC.calls.at(-1))).toEqual({
    path: 'databaseSubitems:setParent',
    args: { databaseId: 'database', rowId: 'row3', parentId: 'row2' },
  });
  // Editing, multi-cell copy/paste, frozen hits, and scrolling stay functional.
  await reset();
  await click(1, 380);
  await grid.press('Enter');
  await page.getByRole('textbox', { name: 'Amount', exact: true }).fill('42');
  await page.getByRole('textbox', { name: 'Amount', exact: true }).press('Enter');
  expect(await page.evaluate(() => window.subitemsQC.events.at(-1))).toEqual({
    kind: 'edit',
    row: 'row1',
    values: { amount: 42 },
  });
  await grid.focus();
  await grid.press('Home');
  await grid.press('Shift+ArrowDown');
  await grid.press('Shift+ArrowRight');
  const copied = await grid.evaluate((element) => {
    const data = new DataTransfer();
    element.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, clipboardData: data }));
    return data.getData('text/plain');
  });
  expect(copied).toBe('Child A\t1\nGrandchild A\t2');
  await grid.evaluate((element) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'Pasted\t9');
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }));
  });
  expect(await page.evaluate(() => window.subitemsQC.events.at(-1))).toMatchObject({
    kind: 'paste',
    start: 1,
    values: { title: 'Pasted', amount: 9 },
  });
  await reset();
  await grid.evaluate((el) => {
    el.scrollLeft = 160;
  });
  await ready();
  await click(1, 100);
  await expect(grid).toHaveAttribute('aria-activedescendant', /-row1-title$/);
  await reset(0);
  await grid.evaluate((el) => {
    el.scrollLeft = 160;
  });
  await ready();
  await click(1, 90);
  await expect(grid).toHaveAttribute('aria-activedescendant', /-row1-title$/);
  await reset();
  await grid.evaluate((el) => {
    el.scrollTop = 9000;
  });
  await ready();
  expect(await page.locator('.db-grid [role="row"]').count()).toBeLessThan(27);
  expect(await page.locator('[data-cell]').count()).toBeLessThanOrEqual(1);
  expect(Number(await canvas.getAttribute('data-first-row'))).toBeGreaterThan(100);
  await reset(1, false);
  await click(1, 100);
  await expect(page.getByLabel('Row actions', { exact: true })).toHaveCount(0);
  await grid.press('Enter');
  expect(await page.evaluate(() => window.subitemsQC.events.at(-1))).toEqual({ kind: 'open', row: 'row1' });
  await reset();
  const audits = [];
  for (const width of [390, 1280])
    for (const dark of [false, true]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((isDark) => document.documentElement.classList.toggle('dark', isDark), dark);
      await reset();
      const audit = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const violations = audit.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        nodes: v.nodes.map((n) => ({ target: n.target, summary: n.failureSummary })),
      }));
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      audits.push({ width, dark, violations, overflow });
      await page.screenshot({ path: `/tmp/atlas-subitems-canvas-${width}-${dark ? 'dark' : 'light'}.png` });
    }
  const result = {
    checks:
      'paint/indent/context, collapse mouse/keyboard, edit Enter, active descendant/levels, all row actions, Tab reparent, TSV, frozen/unfrozen hit testing, bounded DOM/scroll, read-only',
    audits,
    errors,
  };
  await writeFile('/tmp/atlas-subitems-canvas.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  expect(audits.every((a) => a.violations.length === 0 && !a.overflow)).toBe(true);
  expect(errors).toEqual([]);
} finally {
  await browser.close();
}
