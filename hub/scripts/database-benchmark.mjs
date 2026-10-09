// npm run test:databases:performance -- --samples 20
// Builds the real database UI plus a synthetic loopback fixture. No WorkOS,
// Supabase, production credentials, external sites or shared atlas schema.
import { build as bundle } from 'esbuild';
import { build as buildUi } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const hub = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const temp = `/tmp/atlas-database-benchmark-${randomUUID()}`;
const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const samples = Number(arg('--samples', '20'));
if (!Number.isInteger(samples) || samples < 1 || samples > 100) throw new Error('Use 1–100 samples');
await mkdir(temp, { recursive: true });
let fixture, server, browser;
try {
  await bundle({
    entryPoints: [path.join(hub, 'tests/database-browser/backend.ts')],
    outfile: `${temp}/backend.mjs`,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
    loader: { '.css': 'empty' },
    external: ['vitest', 'convex-test'],
    banner: {
      js: "import { createRequire as __atlasRequire } from 'node:module'; const require = __atlasRequire(import.meta.url);",
    },
  });
  const { fixture: createFixture } = await import(pathToFileURL(`${temp}/backend.mjs`));
  console.log('Seeding 10,000 rows × 25 properties through real 500-row mutations…');
  const seedStarted = performance.now();
  fixture = await createFixture({ profile: process.argv.includes('--profile') });
  const searchPlan = await fixture.explainSearch();
  console.log('Search EXPLAIN:', JSON.stringify(searchPlan));
  console.log(`Seed writes: ${(performance.now() - seedStarted).toFixed(0)} ms`);
  console.log(`Seeded ${fixture.rows} rows × ${fixture.properties} properties in isolated ${fixture.schema}`);
  if (process.argv.includes('--seed-only') || process.argv.includes('--seed-check')) {
    console.log(
      JSON.stringify(
        {
          schema: fixture.schema,
          workspaceId: fixture.workspaceId,
          databaseId: fixture.databaseId,
          rows: fixture.rows,
          properties: fixture.properties,
        },
        null,
        2,
      ),
    );
    if (process.argv.includes('--seed-only')) {
      console.log('This seed is retained. To remove it, use db:seed:databases -- --cleanup <schema>.');
      await fixture.close(true);
      fixture = null;
    }
  } else {
    await buildUi({
      configFile: false,
      root: hub,
      plugins: [react(), tailwindcss()],
      resolve: {
        alias: [
          { find: '@', replacement: path.join(hub, 'src') },
          { find: /^convex\/react$/, replacement: path.join(hub, 'src/backend/react.tsx') },
          { find: /^@workos-inc\/authkit-react$/, replacement: path.join(hub, 'tests/database-browser/auth.tsx') },
          { find: /^@convex-dev\/presence\/react$/, replacement: path.join(hub, 'src/backend/presence.ts') },
        ],
      },
      build: {
        outDir: `${temp}/ui`,
        emptyOutDir: true,
        rollupOptions: { input: path.join(hub, 'tests/database-browser/index.html') },
      },
      logLevel: 'warn',
    });
    const clients = new Set();
    await mkdir('/tmp/atlas-database-qa', { recursive: true });
    const rpcLog = [];
    server = createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/benchmark/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-store',
            'connection': 'keep-alive',
          });
          res.write(': ready\n\n');
          clients.add(res);
          req.on('close', () => clients.delete(res));
          return;
        }
        let body = '';
        if (req.method === 'POST')
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 10_000_000) throw new Error('Body too large');
          }
        const reply = (value) => {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify(value));
        };
        if (url.pathname === '/benchmark/manifest')
          return reply({
            workspaceId: fixture.workspaceId,
            databaseId: fixture.databaseId,
            workspace: fixture.workspace,
            properties: (await fixture.call('query', 'databases:get', { databaseId: fixture.databaseId })).value
              .database.properties,
          });
        if (url.pathname === '/benchmark/csv') {
          res.writeHead(200, { 'content-type': 'text/csv' });
          return res.end(fixture.csv);
        }
        if (url.pathname === '/benchmark/explain') return reply(await fixture.explain());
        if (url.pathname === '/benchmark/agent') return reply(await fixture.agentQuery());
        if (url.pathname === '/benchmark/log') return reply(rpcLog);
        if (url.pathname === '/benchmark/clear') {
          await fixture.clearImport(JSON.parse(body).databaseId);
          return reply({ ok: true });
        }
        if (url.pathname === '/benchmark/verify-undo') {
          const { databaseId, batchId, undoId } = JSON.parse(body);
          return reply(await fixture.verifyImportUndo(databaseId, batchId, undoId));
        }
        if (url.pathname === '/api/rpc' || url.pathname === '/benchmark/external') {
          const { calls } = JSON.parse(body);
          const results = [];
          fixture.notices.length = 0;
          for (const c of calls) {
            const started = performance.now();
            const log = { path: c.path, kind: c.kind, args: c.args };
            rpcLog.push(log);
            const result = await fixture.call(c.kind, c.path, c.args);
            results.push(result);
            if (c.path === 'databases:undo') log.undo = result.value;
            if (result.phases) log.phases = result.phases;
            log.ms = performance.now() - started;
          }
          if (url.pathname === '/benchmark/external')
            for (const notice of fixture.notices)
              for (const client of clients) client.write(`data: ${JSON.stringify(notice)}\n\n`);
          fixture.notices.length = 0;
          return reply({ results });
        }
        const asset = url.pathname.startsWith('/assets/')
          ? path.join(temp, 'ui', url.pathname)
          : path.join(temp, 'ui/tests/database-browser/index.html');
        const data = await readFile(asset);
        res.writeHead(200, {
          'content-type': asset.endsWith('.js')
            ? 'text/javascript'
            : asset.endsWith('.css')
              ? 'text/css'
              : asset.endsWith('.woff2')
                ? 'font/woff2'
                : 'text/html',
          'cache-control': 'no-store',
        });
        res.end(data);
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error), stack: error.stack }));
        console.error(error);
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', (error) => {
      errors.push(String(error));
      console.error('Browser:', String(error));
    });
    const timings = {};
    const measure = async (name, fn) => {
      const list = (timings[name] ??= []);
      const start = performance.now();
      const extra = await fn();
      list.push(performance.now() - start);
      return extra;
    };
    const ready = async (empty = false) => {
      await page
        .locator(empty ? '.db-grid' : '.db-grid-canvas[data-first-row]')
        .first()
        .waitFor();
      await page.evaluate(() => window.benchmark.frame());
    };
    const fresh = async () => {
      await page.evaluate(async () => {
        window.benchmark.fresh();
        await window.benchmark.frame();
      });
      await ready();
    };
    const response = (path) =>
      page.waitForResponse(
        (r) =>
          r.url().endsWith('/api/rpc') &&
          r
            .request()
            .postDataJSON()
            .calls.some((c) => c.path === path),
      );
    const tab = async (name) => {
      const fetched = ['Table', 'List', 'Gallery'].includes(name) ? null : response('databases:view');
      await page.getByRole('tab', { name, exact: true }).click();
      if (fetched) await fetched;
      await page.evaluate(() => window.benchmark.frame());
      if (['Table', 'Filtered', 'Sorted', 'Grouped'].includes(name)) await ready();
      else if (name === 'Board')
        await page
          .getByRole('button', { name: /^Move Lead/ })
          .first()
          .waitFor();
      else
        await page
          .getByRole('button', { name: /^Lead / })
          .first()
          .waitFor();
    };
    const painted = async (name, action, event) => {
      await page.evaluate((e) => window.benchmark.arm('.db-grid-canvas[data-first-row]', e), event);
      await action();
      (timings[name] ??= []).push(await page.evaluate(() => window.benchmark.measurement));
    };
    for (let i = 0; i < samples; i++) {
      await page.goto(origin);
      await ready();
      (timings.cold_open ??= []).push(await page.evaluate(() => window.benchmark.measurement));
      await painted('warm_open', fresh);
      for (const [name, view] of [
        ['filter', 'Filtered'],
        ['sort', 'Sorted'],
        ['group', 'Grouped'],
      ])
        await painted(name, () => tab(view), 'click');
      // All query caches above are new for each iteration.
      await tab('Table');
      const searchStart = rpcLog.length;
      // Search opens from the toolbar's icon; opening it is not part of the measured search.
      await page.locator('.db-view-toolbar').getByRole('button', { name: 'Search', exact: true }).click();
      await painted(
        'search',
        async () => {
          const fetched = response('databases:view');
          await page.getByLabel('Search this database', { exact: true }).fill('Lead');
          await fetched;
          await ready();
        },
        'input',
      );
      console.log(
        'Search RPC:',
        JSON.stringify(rpcLog.slice(searchStart).map(({ path, ms, phases }) => ({ path, ms, phases }))),
      );
      await measure('agent_query_500', async () => {
        const result = await fetch(`${origin}/benchmark/agent`).then((r) => r.json());
        if (result.rows?.length !== 500) throw new Error('Agent query did not return 500 rows');
      });
      await measure('server_filtered_sorted_grouped', async () => {}); // Replaced below by Postgres execution time.
      timings.server_filtered_sorted_grouped[i] = await fetch(`${origin}/benchmark/explain`).then((r) => r.json());
      await fresh();
      const column = await page.locator('[data-header="amount"]').boundingBox();
      const surface = await page.locator('.db-grid-canvas').boundingBox();
      await page.mouse.click(column.x + column.width / 2, surface.y + 22);
      const cell = page.locator('[data-cell="0:2"]');
      await cell.getByLabel('Edit Amount').first().click();
      await page.getByRole('textbox', { name: 'Amount', exact: true }).fill(String(12000 + i));
      const saved = response('databases:rowsUpdate');
      await page.evaluate(
        (expected) => window.benchmark.arm('[data-cell="0:2"]', 'keydown', expected),
        (12000 + i).toLocaleString('en-IN'),
      );
      await page.getByRole('textbox', { name: 'Amount', exact: true }).press('Enter');
      (timings.cell_optimistic ??= []).push(await page.evaluate(() => window.benchmark.measurement));
      await saved;
      (timings.cell_saved ??= []).push(await page.evaluate(() => window.benchmark.savedElapsed));
      const optimistic = await cell.textContent();
      if (!optimistic.includes('12,')) throw new Error('Optimistic cell value did not appear');
      const rowId = await page.evaluate(async () => (await window.benchmark.query({ limit: 1 })).rows[0]._id);
      const before = rpcLog.length;
      await measure('external_edit', async () => {
        await fetch(`${origin}/benchmark/external`, {
          method: 'POST',
          body: JSON.stringify({
            calls: [
              {
                kind: 'mutation',
                path: 'databases:rowsUpdate',
                args: { databaseId: fixture.databaseId, edits: [{ rowId, values: { amount: 13000 + i } }] },
              },
            ],
          }),
        });
        await page.waitForFunction(
          (expected) => document.querySelector('[data-cell="0:2"]')?.textContent?.includes(expected),
          (13000 + i).toLocaleString('en-IN'),
        );
      });
      const liveCalls = rpcLog
        .slice(before)
        .filter(
          (c) => c.kind === 'query' && ['databases:view', 'databases:open', 'databases:changedRows'].includes(c.path),
        );
      if (!liveCalls.length || liveCalls.some((c) => c.path !== 'databases:changedRows' || c.args.rowIds?.length !== 1))
        throw new Error('Live update refetched a view or did not fetch one changed row');
      console.log(`Latency samples ${i + 1}/${samples}`);
    }
    console.log('Latency measurements:', JSON.stringify(timings));
    // Table scroll traverses all 10,000 rows, including the ten-page cache seam.
    await fresh();
    await page.screenshot({ path: '/tmp/atlas-database-qa/table.png' });
    const scroll = await page.evaluate(async () => {
      const grid = document.querySelector('.db-grid');
      const deltas = [];
      let blanks = 0;
      let prior = performance.now();
      let maxCache = 0;
      let maxCells = 0;
      let frames = 0;
      await new Promise((resolve) => {
        const tick = (now) => {
          if (frames++) deltas.push(now - prior);
          prior = now;
          const canvas = grid.querySelector('canvas');
          if (!canvas || Number(canvas.dataset.visibleRows) < 2) blanks++;
          else {
            const ratio = devicePixelRatio;
            const line = ((44 - (grid.scrollTop % 44)) % 44) + 17;
            const pixels = canvas.getContext('2d').getImageData(12 * ratio, line * ratio, 140 * ratio, 12 * ratio).data;
            let ink = false;
            for (let k = 0; k < pixels.length; k += 4)
              if (pixels[k + 3] > 200 && pixels[k] + pixels[k + 1] + pixels[k + 2] < 450) {
                ink = true;
                break;
              }
            if (!ink) blanks++;
          }
          maxCache = Math.max(maxCache, window.benchmark.cacheRows());
          maxCells = Math.max(maxCells, grid.querySelectorAll('[role="gridcell"]').length);
          grid.scrollTop += 180;
          if (Number(grid.querySelector('canvas')?.dataset.lastRow) >= 10000 || frames > 4000) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      return {
        deltas,
        blanks,
        frames,
        maxCache,
        maxCells,
        lastRow: Number(grid.querySelector('canvas')?.dataset.lastRow),
      };
    });
    if (scroll.lastRow < 10000) throw new Error('Scroll did not traverse 10,000 rows');
    console.log(
      `Scrolled ${scroll.frames} frames; ${scroll.blanks} blanks; cache ${scroll.maxCache}; frame p95 ${[...scroll.deltas].sort((a, b) => a - b)[Math.ceil(scroll.deltas.length * 0.95) - 1]}`,
    );
    await fresh();
    await tab('Board');
    for (let i = 0; i < 9; i++) {
      const fetched = response('databases:view');
      await page.getByRole('button', { name: 'Load more rows', exact: true }).click();
      await fetched;
      await page.evaluate(() => window.benchmark.frame());
    }
    await page.screenshot({ path: '/tmp/atlas-database-qa/board.png' });
    const boardCards = await page.evaluate(
      async () => (await window.benchmark.query({ filters: { propertyId: 'n0', op: 'lt', value: 1000 } })).total,
    );
    if (boardCards !== 1000) throw new Error('Board fixture must contain exactly 1,000 cards');
    const dragFrames = [];
    for (let i = 0; i < samples; i++) {
      const handle = page.getByRole('button', { name: /^Move Lead/ }).first();
      const box = await handle.boundingBox();
      await page.evaluate(() => {
        window.dragTimes = [];
        window.dragging = true;
        let prior;
        const tick = (time) => {
          if (prior) window.dragTimes.push(time - prior);
          prior = time;
          if (window.dragging) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      for (let j = 0; j < 40; j++) {
        await page.mouse.move(box.x + 20 + j * 7, box.y + 25 + (j % 10));
        await page.evaluate(() => new Promise(requestAnimationFrame));
      }
      await page.mouse.up();
      dragFrames.push(
        ...(await page.evaluate(() => {
          window.dragging = false;
          return window.dragTimes;
        })),
      );
      await page.evaluate(() => window.benchmark.frame());
    }
    // Actual CSV UI: parsing, mapping preview, batched transport, creation history,
    // optimistic/live patches and a visible progress update between batches.
    console.log('Board frame p95:', [...dragFrames].sort((a, b) => a - b)[Math.ceil(dragFrames.length * 0.95) - 1]);
    const imports = [];
    const csvBuffer = Buffer.from(fixture.csv);
    for (let i = 0; i < samples; i++) {
      const databaseId = await page.evaluate(() => window.benchmark.createImport());
      await page.evaluate(() => window.benchmark.frame());
      await ready(true);
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Import CSV', exact: true }).click();
      const started = performance.now();
      const logStart = rpcLog.length;
      await page
        .getByLabel('CSV file', { exact: true })
        .setInputFiles({ name: 'leads.csv', mimeType: 'text/csv', buffer: csvBuffer });
      await page.getByRole('button', { name: 'Import rows', exact: true }).click();
      await page.waitForFunction(() => Number(document.querySelector('progress')?.value) >= 500);
      await page.waitForFunction(() => Number(document.querySelector('progress')?.value) === 10000, null, {
        timeout: 60000,
      });
      imports.push(performance.now() - started);
      console.log(`CSV import ${i + 1}/${samples}: ${imports.at(-1).toFixed(0)} ms`);
      const batchId = rpcLog
        .slice(logStart)
        .find((c) => c.path === 'databases:rowsAdd' && c.args.databaseId === databaseId)?.args.batchId;
      if (!batchId) throw new Error('Import did not retain its batch ID');
      await page.getByRole('button', { name: 'Close', exact: true }).click();
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      const item = page.getByRole('menuitem', { name: 'Undo batch', exact: true });
      await item.waitFor();
      const undoStart = rpcLog.length;
      await measure('csv_import_undo', async () => {
        // Undo batch lives in the ⋯ menu, which closes on click; the toast marks completion.
        await item.click();
        try {
          await page
            .locator('[data-sonner-toast]')
            .filter({ hasText: /Batch undone|Undone\./ })
            .first()
            .waitFor({ timeout: 60000 });
        } catch (error) {
          console.log(
            'Undo diagnostics:',
            JSON.stringify({
              calls: rpcLog.slice(undoStart).map(({ path, ms, phases, undo }) => ({ path, ms, phases, undo })),
              toasts: await page.locator('[data-sonner-toast]').allTextContents(),
            }),
          );
          await page.screenshot({ path: '/tmp/atlas-database-qa/undo-failure.png' });
          throw error;
        }
        await page.evaluate(() => window.benchmark.frame());
      });
      const undoCalls = rpcLog.slice(undoStart).filter((c) => c.path === 'databases:undo');
      const restored = undoCalls.reduce((n, c) => n + (c.undo?.restored ?? 0), 0);
      const conflicts = undoCalls.reduce((n, c) => n + (c.undo?.conflicts ?? 0), 0);
      if (restored !== 10000 || conflicts || undoCalls.at(-1)?.undo?.cursor) throw new Error('Import undo failed');
      const verified = await fetch(`${origin}/benchmark/verify-undo`, {
        method: 'POST',
        body: JSON.stringify({ databaseId, batchId, undoId: undoCalls[0].args.undoId }),
      }).then((r) => r.json());
      if (verified.rowCount !== 0) throw new Error('Import undo verification failed');
      console.log(
        'Import undo:',
        JSON.stringify({ restored, conflicts, calls: undoCalls.length, ms: timings.csv_import_undo.at(-1), verified }),
      );
      await fresh();
      await fetch(`${origin}/benchmark/clear`, { method: 'POST', body: JSON.stringify({ databaseId }) });
      console.log(
        'Import RPC:',
        JSON.stringify(
          Object.fromEntries(
            [...new Set(rpcLog.slice(logStart).map((c) => c.path))].map((name) => {
              const calls = rpcLog.slice(logStart).filter((c) => c.path === name);
              const phases = {};
              for (const c of calls)
                for (const [phase, ms] of Object.entries(c.phases ?? {})) phases[phase] = (phases[phase] ?? 0) + ms;
              return [name, { calls: calls.length, ms: Math.round(calls.reduce((sum, c) => sum + c.ms, 0)), phases }];
            }),
          ),
        ),
      );
    }
    timings.csv_import = imports;
    // The canvas keeps the table's keyboard selection and native TSV clipboard.
    await fresh();
    const notes = await page.locator('[data-header="notes"]').boundingBox();
    const surface = await page.locator('.db-grid-canvas').boundingBox();
    await page.mouse.click(notes.x + notes.width / 2, surface.y + 22);
    await page.locator('.db-grid').press('Shift+ArrowDown');
    await page.locator('.db-grid').press('Shift+ArrowRight');
    const copied = await page.evaluate(() => {
      const data = new DataTransfer();
      document
        .querySelector('.db-grid')
        .dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData('text/plain');
    });
    if (copied.split('\n').length !== 2 || copied.split('\n').some((line) => line.split('\t').length !== 2))
      throw new Error('Canvas range copy failed');
    const pasted = response('databases:rowsUpdate');
    await page.evaluate(() => {
      const data = new DataTransfer();
      data.setData('text/plain', 'Pasted first note\t14000\nPasted second note\t14001');
      document
        .querySelector('.db-grid')
        .dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await pasted;
    await page.waitForFunction(() => document.querySelector('[data-cell="1:2"]')?.textContent?.includes('14,001'));
    const savedRange = await page.evaluate(async () =>
      (await window.benchmark.query({ limit: 2 })).rows.map((r) => ({
        notes: r.values.notes,
        amount: r.values.amount,
      })),
    );
    if (
      savedRange[0].notes !== 'Pasted first note' ||
      savedRange[0].amount !== 14000 ||
      savedRange[1].notes !== 'Pasted second note' ||
      savedRange[1].amount !== 14001
    )
      throw new Error('Canvas range paste failed');
    // Smoke every additional view and a phone-width table with real data.
    for (const view of ['List', 'Gallery', 'Calendar']) {
      await fresh();
      await tab(view);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await fresh();
    await page.screenshot({ path: '/tmp/atlas-database-qa/phone.png' });
    const phoneOverflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    if (phoneOverflow) throw new Error('Phone viewport has page-level horizontal overflow');
    if (errors.length) throw new Error(errors.join('\n'));
    const p95 = (values) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * 0.95) - 1)];
    const budgets = {
      cell_optimistic: 50,
      cold_open: 1500,
      warm_open: 400,
      filter: 300,
      sort: 300,
      group: 300,
      search: 300,
      cell_saved: 300,
      external_edit: 1000,
      agent_query_500: 500,
      csv_import: 15000,
      csv_import_undo: 15000,
      server_filtered_sorted_grouped: 100,
    };
    const metrics = Object.fromEntries(
      Object.entries(timings).map(([name, values]) => [
        name,
        {
          samples: values.length,
          p95_ms: +p95(values).toFixed(2),
          max_ms: +Math.max(...values).toFixed(2),
          budget_ms: budgets[name],
          passed: p95(values) < budgets[name],
        },
      ]),
    );
    const report = {
      measuredAt: new Date().toISOString(),
      environment: {
        os: os.release(),
        cpu: os.cpus()[0].model,
        logicalCpus: os.cpus().length,
        browser: await browser.version(),
        viewport: '1366×900',
        loopback: true,
        auth: 'synthetic identity',
        realtime: 'real engine notices via loopback SSE, normal changedRows client',
      },
      rows: 10000,
      properties: 25,
      metrics,
      rawTimings: timings,
      searchPlan,
      table_scroll: {
        ...scroll,
        deltas: undefined,
        p95_frame_ms: +p95(scroll.deltas).toFixed(2),
        fps: +(1000 / p95(scroll.deltas)).toFixed(1),
        passed: p95(scroll.deltas) <= 17.1 && scroll.blanks === 0 && scroll.maxCache <= 1000,
      },
      board_drag: {
        cards: boardCards,
        frames: dragFrames.length,
        p95_frame_ms: +p95(dragFrames).toFixed(2),
        fps: +(1000 / p95(dragFrames)).toFixed(1),
        passed: p95(dragFrames) <= 17.1,
      },
      phoneOverflow,
      limitations: [
        'Local ROG loopback results; production from India on a mid-range laptop is not measured.',
        'Synthetic sign-in omits WorkOS. Cold load measures the database page, not the full authenticated shell.',
        'Supabase network delivery is replaced by loopback SSE; row-level patching and changedRows are real.',
      ],
    };
    const output = path.resolve(arg('--output', path.join(hub, '../docs/databases/performance-results.json')));
    await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (
      !Object.values(metrics).every((metric) => metric.passed) ||
      !report.table_scroll.passed ||
      !report.board_drag.passed
    )
      process.exitCode = 1;
  }
} finally {
  await browser?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  await fixture?.close();
  await rm(temp, { recursive: true, force: true });
}
