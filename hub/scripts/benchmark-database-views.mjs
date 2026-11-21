// No HTTP server or external services: Playwright routes assets and API calls locally.
// Run: ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54332/postgres node --import tsx scripts/benchmark-database-views.mjs
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from '@playwright/test';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { jsonToConvex } from 'convex/values';
import { fixture } from '../tests/database-browser/backend.ts';
import { stableSerialize } from '../shared/databases.ts';

if (!process.env.ATLAS_TEST_DATABASE_URL) throw new Error('Set ATLAS_TEST_DATABASE_URL to the track test database');
const output = '/tmp/atlas-views-benchmark';
await mkdir(output, { recursive: true });
await build({
  configFile: false,
  envDir: false,
  logLevel: 'warn',
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      { find: /^@\/auth$/, replacement: path.resolve('tests/database-browser/auth.ts') },
      { find: '@', replacement: path.resolve('src') },
      { find: /^convex\/react$/, replacement: path.resolve('src/backend/react.tsx') },
      { find: /^@convex-dev\/presence\/react$/, replacement: path.resolve('src/backend/presence.ts') },
    ],
  },
  build: {
    outDir: `${output}/app`,
    emptyOutDir: true,
    rollupOptions: { input: path.resolve('tests/database-browser/views.html') },
  },
});
console.log('Built benchmark. Seeding 10,000 rows × 25 properties on the track database…');
const backend = await fixture();
let browser;
const report = {
  environment:
    'Local loopback Postgres and headless Chromium on shared ROG; no India production-network or cold-auth measurements',
  rows: backend.rows,
  properties: backend.properties,
  budgets: { warmOpenMs: 400, scrollFps: 60, saveMs: 300, queryP95Ms: 100 },
  samples: {},
  checks: [],
};
const p95 = (values) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * 0.95) - 1)];
const call = async (kind, name, args) => jsonToConvex((await backend.call(kind, name, args)).value);
try {
  const timelineView = await call('mutation', 'databases:saveView', {
    databaseId: backend.databaseId,
    name: 'Timeline',
    type: 'timeline',
    config: {
      settings: { dateProperty: 'date', timelineZoom: 'day', timelineTable: true },
      visibleProperties: (
        await call('query', 'databases:get', { databaseId: backend.databaseId })
      ).database.properties.map((property) => property.id),
    },
  });
  const docId = await call('mutation', 'docs:create', {
    workspaceId: backend.workspaceId,
    title: 'Three views benchmark',
  });
  const personalView = await call('mutation', 'databases:saveView', {
    databaseId: backend.databaseId,
    name: 'My amounts',
    type: 'table',
    visibility: 'personal',
    config: { visibleProperties: ['title', 'amount'], sorts: [{ propertyId: 'amount', direction: 'desc' }] },
  });
  const data = await call('query', 'databases:open', { databaseId: backend.databaseId });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const writes = [];
  let viewWrites = 0;
  await page.addInitScript({
    content: `window.fixture = ${JSON.stringify({ data, docId, timelineView, personalView, workspace: backend.workspace })};`,
  });
  const tableReady = async (selector = '.db-grid-canvas') => {
    await page.waitForFunction((selector) => {
      const canvas = document.querySelector(selector);
      if (!canvas || Number(canvas.dataset.visibleRows) < 1 || canvas.width < 150) return false;
      const pixels = canvas
        .getContext('2d')
        .getImageData(12 * devicePixelRatio, 17 * devicePixelRatio, 140 * devicePixelRatio, 12 * devicePixelRatio).data;
      for (let k = 0; k < pixels.length; k += 4)
        if (pixels[k + 3] > 200 && pixels[k] + pixels[k + 1] + pixels[k + 2] < 450) return true;
      return false;
    }, selector);
  };
  // A .localhost name is a secure context, so the app has crypto.randomUUID (every write's id).
  await page.route('http://atlas-views-benchmark.localhost/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/rpc') {
      const { calls } = route.request().postDataJSON();
      const results = await Promise.all(
        calls.map(async ({ kind, path: name, args }) => {
          const started = performance.now();
          try {
            const result = await backend.call(kind, name, jsonToConvex(args));
            if (name === 'databases:rowsUpdate') writes.push(performance.now() - started);
            if (name === 'databases:saveView') viewWrites++;
            return result;
          } catch (error) {
            return { status: 'error', errorMessage: error.message, code: 'benchmark_error' };
          }
        }),
      );
      await route.fulfill({ json: { results } });
      return;
    }
    try {
      const filename = path.join(
        output,
        'app',
        url.pathname === '/' ? 'tests/database-browser/views.html' : url.pathname,
      );
      const body = await readFile(filename);
      const contentType = filename.endsWith('.html')
        ? 'text/html'
        : filename.endsWith('.js')
          ? 'text/javascript'
          : filename.endsWith('.css')
            ? 'text/css'
            : 'application/octet-stream';
      await route.fulfill({ body, contentType });
    } catch {
      await route.fulfill({ status: 404, body: 'Not found' });
    }
  });
  await page.goto('http://atlas-views-benchmark.localhost/');
  await page.locator('.db-timeline-bar').first().waitFor({ timeout: 30000 });
  // Warm both renderer trees and their query caches once before measuring navigation.
  await page.evaluate(() => window.benchmark.show('doc'));
  await page.locator('.db-linked-view').nth(2).waitFor({ timeout: 30000 });
  await page.evaluate(() => window.benchmark.show('timeline'));
  await page.locator('.db-timeline-bar').first().waitFor();
  const open = [],
    docs = [],
    allEmbeds = [],
    fromDoc = [];
  for (let sample = 0; sample < 20; sample++) {
    let started = performance.now();
    await page.evaluate(() => window.benchmark.show('doc'));
    await tableReady('.db-linked-view .db-grid-canvas');
    docs.push(performance.now() - started);
    await page.locator('.db-linked-view').nth(2).waitFor();
    allEmbeds.push(performance.now() - started);
    started = performance.now();
    await page.evaluate(() => window.benchmark.show('timeline'));
    await page.locator('.db-timeline-bar').first().waitFor();
    fromDoc.push(performance.now() - started);
    await page.evaluate(() => window.benchmark.show('table'));
    await tableReady();
    started = performance.now();
    await page.evaluate(() => window.benchmark.show('timeline'));
    await page.locator('.db-timeline-bar').first().waitFor();
    open.push(performance.now() - started);
  }
  report.samples.timelineWarmOpenMs = { p95: p95(open), samples: open };
  report.samples.timelineFromThreeEmbedsMs = { p95: p95(fromDoc), samples: fromDoc };
  report.samples.threeEmbedsAllReadyMs = { p95: p95(allEmbeds), samples: allEmbeds };
  report.samples.threeEmbedsWarmOpenMs = { p95: p95(docs), samples: docs };
  const propertyHeader = page.getByRole('region', {
    name: 'Timeline properties. Scroll horizontally to see selected properties',
  });
  await propertyHeader.evaluate((element) => {
    element.scrollLeft = 640;
  });
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.db-timeline-table')].every((element) => Math.abs(element.scrollLeft - 640) < 1),
  );
  report.checks.push(
    await page.evaluate(() => {
      const header = document.querySelector('.db-timeline-header .db-timeline-table');
      return {
        propertyPaneWidth: header.clientWidth,
        propertyColumnsMounted: header.querySelectorAll('.db-timeline-property').length,
        propertyScrollSynchronized: [...document.querySelectorAll('.db-timeline-table')].every(
          (element) => Math.abs(element.scrollLeft - header.scrollLeft) < 1,
        ),
      };
    }),
  );
  await propertyHeader.evaluate((element) => {
    element.scrollLeft = 0;
  });
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.db-timeline-table')].every((element) => element.scrollLeft === 0),
  );
  report.samples.idleCadence = await page.evaluate(async () => {
    const frames = [];
    let previous = performance.now();
    for (let i = 0; i < 120; i++) {
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      frames.push(now - previous);
      previous = now;
    }
    return { fps: 1000 / (frames.reduce((a, b) => a + b, 0) / frames.length) };
  });
  report.samples.scroll = await page.evaluate(async () => {
    const element = document.querySelector('.db-timeline-scroll');
    const deltas = [];
    let previous = performance.now();
    let maxBars = 0;
    let blankFrames = 0;
    for (let i = 0; i < 180; i++) {
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      deltas.push(now - previous);
      previous = now;
      element.scrollTop += i < 90 ? 20 : -20;
      element.scrollLeft += i < 90 ? 8 : -8;
      const bounds = element.getBoundingClientRect();
      if (
        [...element.querySelectorAll('.db-timeline-row.animate-pulse')].some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top < bounds.bottom && rect.bottom > bounds.top + 40;
        })
      )
        blankFrames++;
      maxBars = Math.max(maxBars, document.querySelectorAll('.db-timeline-bar').length);
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    return {
      fps: 1000 / (deltas.reduce((a, b) => a + b, 0) / deltas.length),
      frameP95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
      maxBars,
      blankFrames,
      frames: deltas.length,
    };
  });
  // Capture frame cadence during an actual pointer drag, then resize a bar edge.
  const move = page.getByRole('button', { name: 'Move Lead 00000', exact: true });
  await page.locator('.db-timeline-scroll').evaluate((element) => {
    element.scrollTop = 0;
    element.scrollLeft = 260 * 64;
  });
  await page.locator('.db-timeline-scroll').evaluate((element) => {
    element.scrollLeft = ((Date.parse('2026-10-01') - Date.parse('2025-01-01')) / 86400000) * 64 - 80;
  });
  const box = await move.boundingBox();
  if (!box) throw new Error('First timeline bar was not available after scrolling');
  await page.evaluate(() => {
    window.dragFrames = [];
    window.dragActive = true;
    let previous = performance.now();
    const tick = (now) => {
      if (!window.dragActive) return;
      window.dragFrames.push(now - previous);
      previous = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 128, box.y + box.height / 2, { steps: 30 });
  await page.mouse.up();
  report.samples.drag = await page.evaluate(() => {
    window.dragActive = false;
    const frames = window.dragFrames;
    return { fps: 1000 / (frames.reduce((a, b) => a + b, 0) / frames.length), frames: frames.length };
  });
  await page.waitForFunction(() => !document.querySelector('.db-timeline-move')?.textContent?.includes('Loading'));
  const resize = page.getByRole('button', { name: 'Change end of Lead 00000', exact: true });
  const edge = await resize.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 64, edge.y + edge.height / 2, { steps: 15 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  // Include keyboard edits so the save percentile covers twenty real writes.
  for (let i = 0; i < 18; i++) {
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/rpc') &&
        response
          .request()
          .postDataJSON()
          .calls.some((call) => call.path === 'databases:rowsUpdate'),
    );
    await move.press(i % 2 ? 'ArrowLeft' : 'ArrowRight');
    await saved;
  }
  report.samples.rowSaveMs = { p95: p95(writes), samples: writes };
  const times = [];
  for (let i = 0; i < 20; i++) times.push(await backend.explain());
  report.samples.queryMs = { p95: p95(times), samples: times };
  await writeFile(`${output}/timings.json`, JSON.stringify(report, null, 2));
  report.checks.push({ browserErrors: errors, virtualRows: report.samples.scroll.maxBars < 100 });
  await page.screenshot({ path: `${output}/timeline-desktop.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  await page.screenshot({ path: `${output}/timeline-phone.png` });
  report.checks.push({
    phonePageOverflow: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
  });
  await page.getByRole('button', { name: 'Database actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View settings', exact: true }).click();
  await page.getByRole('dialog').waitFor();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${output}/options-phone.png` });
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // Integration QA happens after the timing samples, against the same real canvas renderer.
  await page.setViewportSize({ width: 1365, height: 900 });
  await page.evaluate(() => window.benchmark.show('doc'));
  await tableReady('.db-linked-view .db-grid-canvas');
  const embeddedGrid = page.locator('.db-linked-view .db-grid').first();
  // The first arrow key wakes the grid on its first cell; the next one moves.
  await embeddedGrid.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('.db-linked-view [data-cell="0:0"]'));
  await embeddedGrid.press('ArrowDown');
  await page.waitForFunction(() => document.querySelector('.db-linked-view [data-cell="1:0"]'));
  await embeddedGrid.press('Control+Enter');
  try {
    await page.getByRole('dialog').getByText('Lead 00001', { exact: true }).first().waitFor();
  } catch (error) {
    await page.screenshot({ path: `${output}/row-page-failure.png`, fullPage: true });
    console.log(
      JSON.stringify(
        {
          errors,
          state: await page.evaluate(() => ({
            focus: document.activeElement?.outerHTML.slice(0, 500),
            dialogs: [...document.querySelectorAll('[role="dialog"]')].map((element) => element.textContent),
            rowText: document.querySelector('.db-linked-view [data-cell="1:0"]')?.textContent,
            caughtErrors: window.benchmark.caughtErrors,
          })),
        },
        null,
        2,
      ),
    );
    throw error;
  }
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.evaluate(() => window.benchmark.replaceEmbed(1, 'table'));
  await page.locator('.db-linked-view .db-grid-canvas[data-first-row]').nth(1).waitFor();
  const accessibleTables = await page.evaluate(() => {
    const cells = [...document.querySelectorAll('.db-linked-view [role="gridcell"][id]')];
    const grids = [...document.querySelectorAll('.db-linked-view [role="treegrid"]')];
    return {
      embeddedCanvasTables: grids.length,
      distinctCellIds: new Set(cells.map((cell) => cell.id)).size === cells.length,
      activeCellsBelongToGrid: grids.every((grid) =>
        grid.contains(document.getElementById(grid.getAttribute('aria-activedescendant'))),
      ),
      embeddedRowPageOpened: true,
    };
  });
  if (!accessibleTables.distinctCellIds || !accessibleTables.activeCellsBelongToGrid)
    throw new Error('Embedded canvas accessibility references crossed tables');
  report.checks.push(accessibleTables);
  await page.locator('.db-linked-view').first().getByRole('button', { name: 'Database actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View settings', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Amount', exact: true }).uncheck();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.locator('.db-linked-view').first().locator('[data-header="amount"]').waitFor({ state: 'detached' });
  const source = await call('query', 'databases:get', { databaseId: backend.databaseId });
  const sourceUnchanged = JSON.stringify(source.views[0].config) === JSON.stringify(data.views[0].config);
  if (!sourceUnchanged) throw new Error('Embedded settings modified the source view');
  report.checks.push({ embeddedPropertiesIndependent: true, sourceViewUnchanged: sourceUnchanged });
  await page.screenshot({ path: `${output}/embeds-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${output}/embeds-phone.png`, fullPage: true });
  const phoneCanvas = await page.evaluate(() => {
    const grid = document.querySelector('.db-linked-view .db-grid');
    const header = grid.querySelector('.db-grid-header');
    const canvas = grid.querySelector('canvas');
    return {
      embeddedPhoneOverflow: document.documentElement.scrollWidth > innerWidth,
      canvasMatchesPhoneHeader:
        Math.abs(canvas.getBoundingClientRect().top - header.getBoundingClientRect().bottom) < 1,
    };
  });
  if (phoneCanvas.embeddedPhoneOverflow || !phoneCanvas.canvasMatchesPhoneHeader)
    throw new Error('Embedded phone canvas layout failed');
  report.checks.push(phoneCanvas);

  await page.evaluate(() => window.benchmark.show('personal'));
  await tableReady();
  await page.waitForFunction(() => document.querySelector('[data-cell="0:0"]')?.textContent?.includes('Lead 09999'));
  if ((await page.locator('[data-header]').count()) !== 2) throw new Error('Personal canvas columns were not applied');
  report.checks.push({ personalCanvasSortAndProperties: true });
  await page.screenshot({ path: `${output}/personal-phone.png` });
  await page.evaluate(() => window.benchmark.show('viewer'));
  await tableReady();
  await page.getByRole('button', { name: 'Database actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View settings', exact: true }).click();
  await page.getByRole('button', { name: 'Add sort', exact: true }).click();
  // The sort's property is a menu and its direction two buttons (selectOption works on a native select only).
  await page.getByLabel('Sort 1 property', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Amount', exact: true }).click();
  await page.getByRole('group', { name: 'Sort 1 direction', exact: true }).getByRole('button', { name: 'High to low' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('[data-cell="0:0"]')?.textContent?.includes('Lead 09999'));
  await page.getByRole('button', { name: 'Database actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Save as personal view', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.benchmark.show('table'));
  await tableReady();
  await page.evaluate(() => window.benchmark.show('viewer'));
  await tableReady();
  await page.waitForFunction(() => document.querySelector('[data-cell="0:0"]')?.textContent?.includes('Lead 09999'));
  const caughtErrors = await page.evaluate(() => window.benchmark.caughtErrors);
  if (viewWrites !== 0 || errors.length || caughtErrors.length)
    throw new Error('Canvas integration wrote source settings or raised browser errors');
  report.checks.push({ viewerCanvasSessionRestored: true, sourceViewWrites: viewWrites });

  // Exercise the three tracks together on the real engine, after the timed 10k fixture.
  const targetId = await call('mutation', 'databases:create', {
    workspaceId: backend.workspaceId,
    name: 'Combined targets',
  });
  const targets = await call('mutation', 'databases:rowsAdd', {
    databaseId: targetId,
    rows: [{ title: 'Combined company' }],
  });
  const combinedId = await call('mutation', 'databases:create', {
    workspaceId: backend.workspaceId,
    name: 'Combined views',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'date', name: 'Date', type: 'date' },
      { id: 'end', name: 'End', type: 'date' },
      { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: targetId } } },
      {
        id: 'score',
        name: 'Score',
        type: 'formula',
        settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } },
      },
      {
        id: 'error',
        name: 'Error',
        type: 'formula',
        settings: { formula: { expression: '1 / 0', resultType: 'number' } },
      },
      {
        id: 'count',
        name: 'Count',
        type: 'rollup',
        settings: { rollup: { relationId: 'company', operation: 'count' } },
      },
    ],
  });
  const today = new Date().toISOString().slice(0, 10);
  const combinedRows = await call('mutation', 'databases:rowsAdd', {
    databaseId: combinedId,
    rows: [
      { title: 'Combined parent', amount: 0 },
      { title: 'Combined child', amount: 2, company: targets.ids, date: { start: today }, end: { start: today } },
    ],
  });
  await call('mutation', 'databaseSubitems:setParent', {
    databaseId: combinedId,
    rowId: combinedRows.ids[1],
    parentId: combinedRows.ids[0],
  });
  const combinedSource = (await call('query', 'databases:get', { databaseId: combinedId })).views[0];
  const combinedConfig = {
    sorts: [{ propertyId: 'score', direction: 'desc' }],
    filters: { propertyId: 'score', op: 'gte', value: 2 },
  };
  await call('mutation', 'databases:saveView', {
    databaseId: combinedId,
    viewId: combinedSource._id,
    name: 'Shared combined',
    type: 'table',
    config: combinedConfig,
  });
  await call('mutation', 'databases:saveView', {
    databaseId: combinedId,
    name: 'Personal combined',
    type: 'table',
    visibility: 'personal',
    config: combinedConfig,
  });
  await call('mutation', 'databases:saveView', {
    databaseId: combinedId,
    name: 'Timeline combined',
    type: 'timeline',
    config: {
      ...combinedConfig,
      settings: { dateProperty: 'date', endDateProperty: 'end', timelineTable: true },
      visibleProperties: ['title', 'company', 'error'],
    },
  });
  const combinedData = await call('query', 'databases:open', { databaseId: combinedId });
  await page.setViewportSize({ width: 1365, height: 900 });
  await page.evaluate(({ data, docId }) => window.benchmark.useData(data, docId), { data: combinedData, docId });
  await page.waitForFunction(
    ({ child }) => {
      const grids = [...document.querySelectorAll('.db-linked-view [role="treegrid"]')];
      return (
        grids.length === 2 &&
        grids.every((grid) => {
          const cell = grid.querySelector(`[role="gridcell"][id$="-${child}-title"]`);
          return (
            cell?.parentElement.getAttribute('aria-level') === '2' &&
            grid.textContent.includes('parent context') &&
            grid.querySelector('[aria-invalid="true"]') &&
            [...grid.querySelectorAll('a')].some((link) => link.textContent.includes('Combined company'))
          );
        })
      );
    },
    { child: combinedRows.ids[1] },
  );
  const firstCombined = page.locator('.db-linked-view').first();
  await firstCombined.getByRole('treegrid').focus();
  await page.keyboard.press('ArrowLeft');
  await firstCombined.locator(`[role="gridcell"][id$="-${combinedRows.ids[1]}-title"]`).waitFor({ state: 'detached' });
  await page.keyboard.press('ArrowRight');
  await firstCombined.locator(`[role="gridcell"][id$="-${combinedRows.ids[1]}-title"]`).waitFor();
  await firstCombined.getByRole('button', { name: 'Database actions', exact: true }).click();
  await page.getByRole('menuitem', { name: 'View settings', exact: true }).click();
  await page.getByLabel('Sort 1 property', { exact: true }).click();
  await page.getByRole('menuitem', { name: 'Count', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('.db-linked-view')?.textContent.includes('Combined child'));
  let combinedAfter;
  for (let attempt = 0; attempt < 100; attempt++) {
    combinedAfter = await call('query', 'databases:get', { databaseId: combinedId });
    if (combinedAfter.database.storedComputed.includes('count')) break;
    await page.waitForTimeout(50);
  }
  if (
    !combinedAfter.database.storedComputed.includes('count') ||
    stableSerialize(combinedAfter.views[0].config) !== stableSerialize(combinedConfig)
  )
    throw new Error('Local computed sort failed to prepare independently');
  await page.evaluate(() => window.benchmark.show('personal'));
  await page.waitForFunction(
    () =>
      document.querySelector('[role="treegrid"]')?.textContent.includes('Combined company') &&
      document.querySelector('[role="treegrid"] [aria-invalid="true"]'),
  );
  await page.evaluate(() => window.benchmark.show('timeline'));
  await page.locator('.db-timeline-bar').first().waitFor();
  await page.waitForFunction(
    () =>
      document
        .querySelector('.db-timeline-table')
        ?.parentElement.parentElement.textContent.includes('Combined company') &&
      document.querySelector('.db-timeline-table')?.parentElement.parentElement.textContent.includes('Error:'),
  );
  const combinedErrors = await page.evaluate(() => window.benchmark.caughtErrors);
  if (viewWrites || errors.length || combinedErrors.length)
    throw new Error('Combined views raised errors or wrote shared settings');
  report.checks.push({
    combinedNestedEmbedsAndPersonalRelationsErrors: true,
    embeddedCollapse: true,
    blockLocalComputedSortPrepared: true,
    sourceViewWrites: viewWrites,
    timelineRelationAndErrorCells: true,
  });
  await page.screenshot({ path: `${output}/combined-timeline.png`, fullPage: true });
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  await browser?.close();
  await backend.close();
}
