// Production import dialog; all browser/API requests mocked, no server or Google credentials.
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium, expect } from '@playwright/test';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hub = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const temp = await mkdtemp('/tmp/atlas-sheets-ui-');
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
      rollupOptions: { input: path.join(hub, 'tests/database-browser/sheets.html') },
    },
    logLevel: 'warn',
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errors = [];
  const loads = [];
  const batches = [];
  let failed = false;
  let privateSheet = false;
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/rpc') {
      const { calls } = route.request().postDataJSON();
      const results = calls.map((call) => {
        let value;
        if (call.path === 'databaseRelations:targets') value = [];
        else if (call.path === 'databaseSheets:load') {
          loads.push(call.args);
          if (privateSheet)
            return {
              status: 'error',
              errorData: {
                code: 'forbidden',
                message:
                  "This sheet isn't shared. In Google Sheets choose Share → Anyone with the link → Viewer, or download it as CSV and import that.",
              },
            };
          value = call.args.tabsOnly
            ? {
                gid: '7',
                tabs: [
                  { gid: '0', name: 'Archive' },
                  { gid: '7', name: 'Leads' },
                ],
                note: '',
              }
            : {
                csv: `Name,Amount,Email\n${Array.from({ length: 501 }, (_, i) => `Lead ${i},${i},lead${i}@example.com`).join('\n')}`,
              };
        } else if (call.path === 'databases:properties') value = null;
        // No import of this database left part done.
        else if (call.path === 'databaseImports:latest') value = null;
        else if (call.path === 'databases:rowsAdd') {
          batches.push(call.args);
          if (call.args.rows.length === 1 && !failed) {
            failed = true;
            return { status: 'error', errorMessage: 'Temporary batch failure' };
          }
          value = { added: call.args.rows.length, batchId: call.args.batchId };
        } else throw new Error(`Unexpected RPC ${call.path}`);
        return { status: 'success', value };
      });
      return route.fulfill({ json: { results } });
    }
    const asset = url.pathname.startsWith('/assets/')
      ? path.join(temp, url.pathname)
      : path.join(temp, 'tests/database-browser/sheets.html');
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
  /** The system Select: open it, then choose by the option's name (selectOption works on a native select only). */
  const choose = async (name, option) => {
    await page.getByRole('combobox', { name }).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  };
  // New-database entry opens the Sheets flow immediately.
  await page.goto('https://atlas.test/sheets?import=sheet');
  await expect(page.getByRole('heading', { name: 'Import from Google Sheets' })).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Google Sheets link' })
    .fill('https://docs.google.com/spreadsheets/d/test_sheet/edit#gid=7');
  await page.getByRole('button', { name: 'Find tabs' }).click();
  await expect(page.getByRole('combobox', { name: 'Sheet tab' })).toHaveText('Leads');
  await choose('Sheet tab', 'Archive');
  await page.getByRole('button', { name: 'Load tab' }).click();
  await expect(page.getByRole('combobox', { name: 'Map Email' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Type for Email' })).toHaveText('Email');
  await choose('Import key column', 'Name');
  await page.getByRole('button', { name: 'Import rows', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Completed batches are kept');
  await expect(page.getByRole('progressbar')).toHaveAttribute('value', '500');
  await page.getByRole('button', { name: 'Resume import' }).click();
  await expect(page.getByRole('progressbar')).toHaveAttribute('value', '501');
  expect(batches.map((b) => b.rows.length)).toEqual([500, 1, 1]);
  expect(new Set(batches.map((b) => b.batchId)).size).toBe(1);
  expect(batches.every((b) => b.keyProperty === 'title')).toBe(true);
  expect(loads.at(-1).tab).toBe('0');
  await page.goto('https://atlas.test/sheets');
  await page.getByRole('button', { name: 'Import from Google Sheets' }).click();
  privateSheet = true;
  await page
    .getByRole('textbox', { name: 'Google Sheets link' })
    .fill('https://docs.google.com/spreadsheets/d/private_sheet/edit');
  await page.getByRole('button', { name: 'Find tabs' }).click();
  await expect(page.getByRole('alert')).toContainText("This sheet isn't shared");
  await page.goto('https://atlas.test/sheets?viewer=1&import=sheet');
  await expect(page.getByRole('button', { name: 'Import from Google Sheets' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Import from Google Sheets' })).toHaveCount(0);
  expect(errors).toEqual([]);
  console.log(
    JSON.stringify({
      ok: true,
      checks: [
        'new-database entry',
        'import menu',
        'tab selection',
        'inference and mapping',
        'key-column batches',
        'retry and progress',
        'sharing error',
        'viewer controls',
      ],
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
