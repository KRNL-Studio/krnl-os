// The real import panel with local files and intercepted requests.
import { after, before, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const hub = fileURLToPath(new URL('..', import.meta.url));
const entry = 'tests/database-browser/sheets.html';
let assets;
let browser;

before(async () => {
  assets = await mkdtemp(path.join(hub, '.csv-import-test-'));
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    root: hub,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: [
        { find: '@', replacement: path.join(hub, 'src') },
        { find: /^convex\/react$/, replacement: path.join(hub, 'src/backend/react.tsx') },
      ],
    },
    build: { outDir: assets, rollupOptions: { input: path.join(hub, entry) } },
    logLevel: 'error',
  });
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  await browser?.close();
  if (assets) await rm(assets, { recursive: true, force: true });
});

async function openCsv(t, options) {
  const page = await browser.newPage(options);
  t.after(() => page.close());
  await page.addInitScript(() => {
    const read = File.prototype.text;
    File.prototype.text = function () {
      if (this.name !== 'pending.csv') return read.call(this);
      return new Promise((resolve, reject) => {
        window.finishCsvRead = (fail) => {
          if (fail) reject(new Error('Could not read pending.csv'));
          else resolve('Name,Amount\nOld row,1');
        };
      });
    };
  });
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/rpc') {
      const results = route.request().postDataJSON().calls.map(({ path: name }) => ({
        status: 'success',
        value: name === 'databaseRelations:targets' ? [] : null,
      }));
      return route.fulfill({ json: { results } });
    }
    return route.fulfill({ path: path.join(assets, pathname.startsWith('/assets/') ? pathname : entry) });
  });
  await page.goto('https://krnl.test/import');
  await page.getByRole('button', { name: 'Import CSV', exact: true }).click();
  return page;
}

async function openCsvWithPendingRead(t) {
  const page = await openCsv(t);
  await chooseCsv(page, 'pending.csv', '');
  await expect(page.getByText('pending.csv', { exact: true })).toBeVisible();
  return page;
}

async function chooseCsv(page, name, text) {
  await page.getByLabel('CSV file').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
}

async function finishPendingRead(page, fail = false) {
  await page.evaluate(async (fail) => {
    window.finishCsvRead(fail);
    // Give React a frame to commit any updates from the settled read.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, fail);
}

test('an older CSV read cannot replace the newer file preview', async (t) => {
  const page = await openCsvWithPendingRead(t);
  await chooseCsv(page, 'new.csv', 'Name,Amount\nNew row,2');
  const preview = page.getByRole('table');
  await expect(preview).toContainText('New row');

  await finishPendingRead(page);

  await expect(page.getByText('new.csv', { exact: true })).toBeVisible();
  await expect(preview).toContainText('New row');
});

test('an older CSV read failure cannot display an error for the newer file', async (t) => {
  const page = await openCsvWithPendingRead(t);
  await chooseCsv(page, 'new.csv', 'Name,Amount\nNew row,2');
  await expect(page.getByRole('table')).toContainText('New row');

  await finishPendingRead(page, true);

  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a CSV read cannot restore a preview after closing and reopening for Google Sheets', async (t) => {
  const page = await openCsvWithPendingRead(t);
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('[data-slot="sheet-content"]')).toHaveCount(0);
  await finishPendingRead(page);

  await page.getByRole('button', { name: 'Import from Google Sheets', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Google Sheets link' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Import rows', exact: true })).toHaveCount(0);
});

test('a CSV read cannot restore a preview after the open panel switches source', async (t) => {
  const page = await openCsvWithPendingRead(t);
  // Trigger the parent mode change while the modal is still open.
  await page.getByText('Import from Google Sheets', { exact: true }).dispatchEvent('click');
  await expect(page.getByRole('textbox', { name: 'Google Sheets link' })).toBeVisible();

  await finishPendingRead(page);

  await expect(page.getByRole('button', { name: 'Import rows', exact: true })).toHaveCount(0);
});

test('a phone can scroll the ten-column CSV mapping to Import rows', async (t) => {
  const page = await openCsv(t, { viewport: { width: 390, height: 844 }, hasTouch: true });
  const columns = Array.from({ length: 10 }, (_, i) => `Column ${i + 1}`);
  await chooseCsv(page, 'long.csv', `${columns.join(',')}\n${columns.map(() => 'value').join(',')}`);
  const submit = page.getByRole('button', { name: 'Import rows', exact: true });
  await expect(submit).toBeAttached();
  await expect(submit).not.toBeInViewport();
  await page.mouse.move(195, 550);
  await page.mouse.wheel(0, 3000);
  await expect(submit).toBeInViewport();
});
