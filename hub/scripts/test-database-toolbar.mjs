// The real toolbar and property sheet with local data and intercepted requests.
import { after, before, test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { build } from 'vite';

const hub = fileURLToPath(new URL('..', import.meta.url));
const entry = 'tests/database-browser/toolbar.html';
let assets;
let browser;

before(async () => {
  assets = await mkdtemp(path.join(tmpdir(), 'krnl-toolbar-test-'));
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    root: hub,
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: [
        { find: /^@\/auth$/, replacement: path.join(hub, 'tests/database-browser/auth.ts') },
        { find: '@', replacement: path.join(hub, 'src') },
        { find: /^convex\/react$/, replacement: path.join(hub, 'src/backend/react.tsx') },
        { find: /^@convex-dev\/presence\/react$/, replacement: path.join(hub, 'src/backend/presence.ts') },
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

async function openToolbar(t, width) {
  const page = await browser.newPage({ viewport: { width, height: 850 } });
  t.after(() => page.close());
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/rpc') {
      const results = route
        .request()
        .postDataJSON()
        .calls.map(({ path: name }) => ({
          status: 'success',
          value: name === 'databases:view' ? { rows: [], total: 1, cursor: null, groups: [], aggregates: {} } : null,
        }));
      return route.fulfill({ json: { results } });
    }
    const file = path.join(assets, pathname.startsWith('/assets/') ? pathname : entry);
    return route.fulfill({ path: file });
  });
  await page.goto('https://krnl.test/toolbar');
  return page;
}

for (const width of [1100, 390]) {
  test(`Add property returns focus to Properties at ${width}px`, async (t) => {
    const page = await openToolbar(t, width);
    const properties = page.getByRole('button', { name: 'Properties', exact: true });
    await properties.click();
    await page.getByRole('button', { name: 'Add property', exact: true }).click();
    const editor = page.getByRole('dialog');
    await expect(editor.getByRole('heading', { name: 'Choose a type' })).toBeVisible();
    await editor.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(properties).toBeFocused();
  });
}

test('the new-property type picker names the Properties list as its Back destination', async (t) => {
  const page = await openToolbar(t, 1100);
  await page.getByRole('button', { name: 'Properties', exact: true }).click();
  await page.getByRole('button', { name: 'Add property', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: 'Back to properties', exact: true }).click({ timeout: 5000 });
  await expect(editor.getByRole('heading', { name: 'Properties', exact: true })).toBeVisible();
});

test('the filter summary reads correctly when one row out of one matches', async (t) => {
  const page = await openToolbar(t, 1100);
  await page.getByRole('button', { name: 'Filter', exact: true }).click();
  await expect(page.locator('.db-panel-foot')).toHaveText(/1 matching row out of 1/);
});
