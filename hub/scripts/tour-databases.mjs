// Real production components and local Postgres, with assets/RPC routed in Playwright.
// ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres node --import tsx scripts/tour-databases.mjs round-01
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { chromium } from '@playwright/test';
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { jsonToConvex } from 'convex/values';
import { fixture } from '../tests/database-browser/backend.ts';
import { benchmarkProperties } from './seed-databases.ts';

if (!process.env.ATLAS_TEST_DATABASE_URL) throw new Error('Set ATLAS_TEST_DATABASE_URL to local test Postgres');
const round = process.argv[2] ?? 'round-01';
if (!/^[\w-]+$/.test(round)) throw new Error('Use a simple round folder name');
// Screenshots and the report go to ATLAS_TOUR_DIR, or a folder in the system's temporary directory.
const output = `${process.env.ATLAS_TOUR_DIR || path.join(os.tmpdir(), 'atlas-polish')}/${round}`;
const bundle = `${output}/app`;
await mkdir(output, { recursive: true });
const report = { round, shots: [], errors: [], checks: [], fixture: {} };
let backend, browser, activePage;
const call = async (kind, name, args) => jsonToConvex((await backend.call(kind, name, args)).value);
try {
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
      outDir: bundle,
      emptyOutDir: true,
      rollupOptions: { input: path.resolve('tests/database-browser/tour.html') },
    },
  });
  backend = await fixture({ empty: true });
  const workspaceId = backend.workspaceId;
  const companiesId = await call('mutation', 'databases:create', {
    workspaceId,
    name: 'Companies',
    properties: [
      { id: 'title', name: 'Company', type: 'title' },
      { id: 'size', name: 'Team size', type: 'number' },
    ],
  });
  const companies = await call('mutation', 'databases:rowsAdd', {
    databaseId: companiesId,
    rows: [
      { title: 'Acme Studio', size: 24 },
      { title: 'Monsoon Labs', size: 65 },
      { title: 'Kite & Co.', size: 12 },
      { title: 'Northstar Ventures', size: 120 },
      { title: 'Fieldwork', size: 38 },
    ],
  });
  const properties = [
    ...benchmarkProperties.filter((p) => !p.id.startsWith('n') || p.id === 'notes'),
    {
      id: 'company',
      name: 'Company',
      type: 'relation',
      settings: { relation: { databaseId: companiesId, twoWay: true } },
    },
    {
      id: 'team',
      name: 'Team size',
      type: 'rollup',
      settings: { rollup: { relationId: 'company', propertyId: 'size', operation: 'sum' } },
    },
    {
      id: 'score',
      name: 'Forecast',
      type: 'formula',
      settings: {
        format: 'currency',
        currency: '₹',
        formula: { expression: 'prop("Amount") * 0.6', resultType: 'number' },
      },
    },
  ];
  const databaseId = await call('mutation', 'databases:create', {
    workspaceId,
    name: 'Sales pipeline',
    properties,
  });
  await call('mutation', 'databases:update', {
    databaseId,
    description: 'Good conversations, clear next steps. Our October opportunities.',
    icon: '◈',
  });
  const member = (await call('query', 'members:list', { workspaceId }))[0].member._id;
  const names = [
    'Aarav Shah',
    'Maya Menon',
    'Kabir Rao',
    'Ananya Iyer',
    'Rohan Mehta',
    'Zoya Khan',
    'Neel Patel',
    'Isha Bose',
  ];
  const rows = await call('mutation', 'databases:rowsAdd', {
    databaseId,
    rows: Array.from({ length: 40 }, (_, i) => ({
      title:
        i === 0
          ? 'Aarav Shah · Brand refresh'
          : `${names[i % names.length]} · ${['Website redesign', 'Product launch', 'Growth sprint', 'Research project', 'Content studio'][i % 5]}`,
      notes: 'Discovery call went well. Share the proposal and arrange a follow-up with the design team.',
      amount: 25000 + i * 7500,
      source: i % 2 ? 'out' : 'in',
      tags: ['new'],
      status: ['todo', 'doing', 'done'][i % 3],
      ...(i % 8
        ? {
            date: {
              start: `2026-10-${String((i % 24) + 1).padStart(2, '0')}`,
              end: `2026-10-${String((i % 24) + 3).padStart(2, '0')}`,
            },
          }
        : {}),
      person: [member],
      checked: i % 3 === 2,
      url: 'https://example.com',
      email: `${names[i % 8].split(' ')[0].toLowerCase()}${i}@example.com`,
      phone: '+91 9876543210',
      files: [],
      company: [companies.ids[i % companies.ids.length]],
    })),
  });
  for (const i of [1, 2, 5, 6])
    await call('mutation', 'databaseSubitems:setParent', {
      databaseId,
      rowId: rows.ids[i],
      parentId: rows.ids[i < 3 ? 0 : 4],
    });
  const source = (await call('query', 'databases:get', { databaseId })).views[0];
  const tableConfig = {
    visibleProperties: ['title', 'status', 'amount', 'company', 'date', 'person', 'score'],
    widths: { title: 270, company: 190 },
    totals: { amount: 'sum' },
  };
  await call('mutation', 'databases:saveView', {
    databaseId,
    viewId: source._id,
    name: 'Table',
    type: 'table',
    config: tableConfig,
  });
  for (const type of ['board', 'list', 'gallery', 'calendar', 'timeline'])
    await call('mutation', 'databases:saveView', {
      databaseId,
      name: type[0].toUpperCase() + type.slice(1),
      type,
      config: {
        visibleProperties: ['title', 'status', 'amount'],
        ...(type === 'board' ? { groupBy: 'status' } : {}),
        settings: { dateProperty: 'date', timelineTable: true, timelineZoom: 'day', cardSize: 'medium' },
      },
    });
  const template = await call('mutation', 'databaseTemplates:save', {
    databaseId,
    name: 'Inbound lead',
    values: { status: 'todo', source: 'in', notes: 'Ask about goals, timeline and budget.' },
  });
  await call('mutation', 'databaseTemplates:save', {
    databaseId,
    name: 'Discovery call',
    values: { status: 'doing', notes: 'Prepare an agenda and share the call notes.' },
  });
  await call('mutation', 'databaseTemplates:configure', { databaseId, defaultId: template });
  for (const saved of await call('query', 'databaseTemplates:list', { databaseId })) {
    const page = await call('query', 'docs:get', { docId: saved.pageId });
    await call('action', 'docs:write', {
      docId: saved.pageId,
      expectedRevision: page.doc.revision,
      markdown: `## ${saved.name}\n\n- Goals and context\n- Budget and timeline\n- Agreed next steps`,
      mode: 'replace',
    });
  }
  const rowPage = await call('mutation', 'databases:ensurePage', { databaseId, rowId: rows.ids[0] });
  const rowDoc = await call('query', 'docs:get', { docId: rowPage });
  await call('action', 'docs:write', {
    docId: rowPage,
    expectedRevision: rowDoc.doc.revision,
    markdown:
      '## Discovery notes\n\nAarav is planning a brand refresh ahead of the November launch. The team needs a clear visual direction and a flexible website.\n\n## Next steps\n\n- Share two directions by Friday\n- Confirm the scope with the marketing team\n- Schedule a proposal review',
    mode: 'replace',
  });
  const formId = await call('mutation', 'databaseForms:save', {
    databaseId,
    name: 'Let’s work together',
    fields: [
      { propertyId: 'title', label: 'Your name', help: 'What should we call you?', required: true },
      { propertyId: 'email', label: 'Email address', help: 'We’ll reply here.', required: true },
      {
        propertyId: 'notes',
        label: 'Tell us about your project',
        help: 'A few lines about your goals.',
        required: false,
      },
      { propertyId: 'amount', label: 'Budget', help: 'In Indian rupees.', required: false },
    ],
    defaults: { status: 'todo', source: 'in' },
    thankYou: 'Thanks! We’ll be in touch soon.',
  });
  await call('mutation', 'databaseForms:publish', { databaseId, formId, enabled: true });
  const form = (await call('query', 'databaseForms:list', { databaseId }))[0];
  const wideId = await call('mutation', 'databases:create', {
    workspaceId,
    name: 'Research notes',
    properties: [
      { id: 'title', name: 'Project', type: 'title' },
      { id: 'notes', name: 'Detailed research and next steps', type: 'text' },
      ...Array.from({ length: 26 }, (_, i) => ({ id: `extra${i}`, name: `Research dimension ${i + 1}`, type: 'text' })),
    ],
  });
  await call('mutation', 'databases:rowsAdd', {
    databaseId: wideId,
    rows: Array.from({ length: 8 }, (_, i) => ({
      title: `A long project title with stakeholder feedback, decisions and follow-up actions ${i + 1}`,
      notes: 'Interview findings need a careful review before the next design milestone. '.repeat(12),
      ...Object.fromEntries(
        Array.from({ length: 26 }, (_, j) => [
          `extra${j}`,
          'A long research observation that should remain readable on every screen.',
        ]),
      ),
    })),
  });
  const docId = await call('mutation', 'docs:create', { workspaceId, title: 'Pipeline review' });
  const data = await call('query', 'databases:get', { databaseId });
  report.fixture = { rows: 40, properties: properties.length, templates: 2, companies: 5, subitems: 4, embeds: 3 };
  const manifest = {
    workspaceId,
    workspace: backend.workspace,
    databaseId,
    docId,
    embeds: data.views.filter((v) => ['table', 'list', 'timeline'].includes(v.type)),
  };
  backend.notices.length = 0;
  browser = await chromium.launch({ headless: true });
  const devices = process.env.ATLAS_TOUR_DEVICE ? [process.env.ATLAS_TOUR_DEVICE] : ['desktop', 'phone'];
  const themes = process.env.ATLAS_TOUR_THEME ? [process.env.ATLAS_TOUR_THEME] : ['light', 'dark'];
  assert(
    devices.every((device) => ['desktop', 'phone'].includes(device)),
    'Unknown tour device',
  );
  assert(
    themes.every((theme) => ['light', 'dark'].includes(theme)),
    'Unknown tour theme',
  );
  for (const device of devices)
    for (const theme of themes) {
      await call('mutation', 'databases:saveView', {
        databaseId,
        viewId: source._id,
        name: 'Table',
        type: 'table',
        config: tableConfig,
      });
      backend.notices.length = 0;
      const context = await browser.newContext({
        viewport: device === 'desktop' ? { width: 1365, height: 900 } : { width: 390, height: 844 },
        colorScheme: theme,
        reducedMotion: 'reduce',
      });
      const page = await context.newPage();
      activePage = page;
      page.setDefaultTimeout(15000);
      page.on('pageerror', (error) => report.errors.push({ device, theme, kind: 'page', text: error.message }));
      page.on('console', (message) => {
        if (message.type() === 'error') report.errors.push({ device, theme, kind: 'console', text: message.text() });
      });
      await page.addInitScript(
        ({ manifest, theme }) => {
          window.tourFixture = manifest;
          localStorage.setItem('atlas.theme', theme);
        },
        { manifest, theme },
      );
      await page.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        // A .localhost name is a secure context, so the app has crypto.randomUUID (every write's id), and Playwright
        // answers every request here: nothing reaches the network.
        if (url.origin !== 'http://atlas-tour.localhost') {
          await route.abort();
          return;
        }
        if (url.pathname === '/api/rpc') {
          const { calls } = request.postDataJSON();
          const results = [];
          for (const { kind, path: name, args } of calls) {
            try {
              results.push(await backend.call(kind, name, jsonToConvex(args)));
            } catch (error) {
              report.errors.push({ device, theme, kind: 'rpc', path: name, text: error.message });
              results.push({ status: 'error', errorMessage: error.message, code: 'tour_error' });
            }
          }
          const notices = backend.notices.splice(0);
          await route.fulfill({ json: { results } });
          if (notices.length) await page.evaluate((notices) => window.tour?.notify(notices), notices).catch(() => {});
          return;
        }
        if (url.pathname.startsWith('/api/forms/')) {
          const response = await backend.http(
            new Request(request.url(), {
              method: request.method(),
              headers: request.headers(),
              ...(request.method() === 'POST' ? { body: request.postData() } : {}),
            }),
          );
          await route.fulfill({
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: Buffer.from(await response.arrayBuffer()),
          });
          return;
        }
        const filename = path.join(
          bundle,
          url.pathname.startsWith('/assets/') ? url.pathname : 'tests/database-browser/tour.html',
        );
        try {
          await route.fulfill({
            body: await readFile(filename),
            contentType: filename.endsWith('.html')
              ? 'text/html'
              : filename.endsWith('.js')
                ? 'text/javascript'
                : filename.endsWith('.css')
                  ? 'text/css'
                  : 'application/octet-stream',
          });
        } catch {
          await route.fulfill({ status: 404, body: 'Not found' });
        }
      });
      const base = `/w/${workspaceId}/databases/${databaseId}`;
      const ready = async () => {
        await page.locator('.db-grid-canvas[data-first-row]').waitFor();
      };
      const collectCaughtErrors = async () => {
        const caught = await page.evaluate(() => window.tour?.caughtErrors?.splice(0) ?? []);
        report.errors.push(...caught.map((text) => ({ device, theme, kind: 'react', text })));
      };
      const show = async (pathname = base) => {
        await collectCaughtErrors();
        await page.goto(`http://atlas-tour.localhost${pathname}`);
        await page.waitForFunction(() => !!window.tour);
      };
      const settle = async () => {
        await page.evaluate(() => document.fonts.ready);
        await page.waitForFunction(() => window.tour?.ready?.() ?? true);
        await page.waitForTimeout(250);
      };
      const savedRows = () =>
        page.waitForResponse((response) => {
          if (!response.url().endsWith('/api/rpc')) return false;
          return response
            .request()
            .postDataJSON()
            ?.calls?.some((call) => call.path === 'databases:rowsUpdate');
        });
      const shot = async (area, state, fullPage = false) => {
        await settle();
        await collectCaughtErrors();
        const filename = `${area}-${state}-${device}-${theme}.png`;
        await page.screenshot({ path: `${output}/${filename}`, fullPage });
        report.shots.push(filename);
        const layout = await page.evaluate(() => {
          const panels = [
            ...document.querySelectorAll(
              '[role=dialog], [data-slot=dropdown-menu-content], [data-slot=popover-content], details[open] > div',
            ),
          ].filter((element) => element.getBoundingClientRect().width > 0);
          return {
            pageOverflow: document.documentElement.scrollWidth > innerWidth,
            offscreenPanels: panels
              .filter((element) => {
                const box = element.getBoundingClientRect();
                return box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1;
              })
              .map((element) => element.textContent.slice(0, 80)),
          };
        });
        report.checks.push({ shot: filename, ...layout });
        if (process.env.ATLAS_TOUR_ASSERT_LAYOUT === '1') {
          assert.equal(layout.pageOverflow, false, `Page overflow: ${filename}`);
          assert.deepEqual(layout.offscreenPanels, [], `Offscreen menu: ${filename}`);
        }
        console.log(filename);
      };
      const close = async () => {
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'hidden' });
      };
      const check = (name, passed) => {
        report.checks.push({ device, theme, name, passed });
        if (process.env.ATLAS_TOUR_ASSERT_LAYOUT === '1') assert.equal(passed, true, name);
      };
      await show();
      await ready();
      const actions = async (name) => {
        await page.getByRole('button', { name: 'Database actions', exact: true }).click();
        await page.getByRole('menuitem', { name, exact: true }).click();
      };
      for (const type of ['table', 'board', 'list', 'gallery', 'calendar', 'timeline']) {
        await page.getByRole('tab', { name: type[0].toUpperCase() + type.slice(1), exact: true }).click();
        if (type === 'table') await ready();
        else if (type === 'timeline') await page.locator('.db-timeline-bar').first().waitFor();
        else if (type === 'board') await page.locator('section article').first().waitFor();
        else if (type !== 'calendar') await page.locator('.db-card-scroll').first().waitFor();
        await shot(type, 'default');
        if (device === 'phone') {
          if (type === 'table') {
            const canvas = await page.locator('.db-grid-canvas').boundingBox();
            // The inactive parent is painted on canvas; the whole 44px control must toggle it.
            await page.mouse.click(canvas.x + 50, canvas.y + 4 * 44 + 22);
            await page.getByRole('button', { name: 'Expand sub-items', exact: true }).waitFor();
            check('Phone canvas sub-item control has a 44px hit area', true);
            await page.getByRole('button', { name: 'Expand sub-items', exact: true }).click();
            await ready();
          }
          check(
            'Phone toolbar fits one action row',
            await page.locator('.db-view-toolbar').evaluate((element) => element.getBoundingClientRect().height <= 45),
          );
          check(
            'Phone action targets are at least 44px',
            await page.locator('.db-view-toolbar > button').evaluateAll((buttons) =>
              buttons.every((button) => {
                const box = button.getBoundingClientRect();
                return box.height >= 44 && box.width >= 44;
              }),
            ),
          );
          if (type === 'list')
            check(
              'Phone list titles get the full row',
              await page
                .locator('.db-list-row > button:not([data-row-actions])')
                .first()
                .evaluate((button) => button.getBoundingClientRect().width > 280),
            );
          if (type === 'timeline') {
            check(
              'Phone timeline control boxes are at least 44px',
              await page.locator('.db-timeline-bar button').evaluateAll((buttons) =>
                buttons
                  .filter((button) => button.getBoundingClientRect().width > 0)
                  .every((button) => {
                    const box = button.getBoundingClientRect();
                    return box.height >= 44 && box.width >= 44;
                  }),
              ),
            );
            check(
              'Phone timeline preserves duration widths',
              await page
                .locator('.db-timeline-bar')
                .evaluateAll((bars) =>
                  bars.every((bar) => Math.abs(bar.getBoundingClientRect().width - parseFloat(bar.style.width)) < 1),
                ),
            );
            await page.getByRole('button', { name: 'Open Rohan Mehta · Content studio', exact: true }).click();
            await page.getByRole('dialog').getByRole('button', { name: 'Open full page', exact: true }).waitFor();
            check('Phone timeline tap opens the row for date editing', true);
            await close();
          }
          if (type === 'calendar')
            check(
              'Phone calendar dates fit without sideways clipping',
              await page.locator('.db-calendar-grid').evaluate((grid) => grid.scrollWidth <= grid.clientWidth),
            );
        }
        if (type === 'board')
          check(
            'Empty unassigned board group is hidden by default',
            !(await page.getByText('No status 0', { exact: true }).isVisible()),
          );
        if (type === 'board') {
          const handle = page.getByRole('button', { name: 'Move Aarav Shah · Brand refresh', exact: true });
          await handle.scrollIntoViewIfNeeded();
          const box = await handle.boundingBox();
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(box.x + 90, box.y + 80, { steps: 12 });
          await shot('board', 'dragging');
          await page.mouse.up();
          await actions('View settings');
          await page.getByRole('checkbox', { name: 'Show empty unassigned group', exact: true }).check();
          await close();
          await settle();
          check(
            'Board can show the empty unassigned drop target',
            await page.getByRole('button', { name: /No status/ }).isVisible(),
          );
          await actions('View settings');
          await page.getByRole('checkbox', { name: 'Show empty unassigned group', exact: true }).uncheck();
          await close();
          await settle();
        }
      }
      await page.getByRole('tab', { name: 'Table', exact: true }).click();
      await ready();
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      await shot('menu', 'actions');
      await page.keyboard.press('Escape');
      await actions('Manage view');
      await shot('menu', 'manage-view');
      // The system Select: open it, then choose (selectOption works on a native select only).
      await page.getByLabel('Duplicate view visibility', { exact: true }).click();
      await page.getByRole('option', { name: 'Personal', exact: true }).click();
      await page.getByRole('button', { name: 'Duplicate view', exact: true }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await settle();
      check(
        'Duplicated personal view has a lock icon',
        (await page.getByRole('tab', { selected: true }).locator('svg').count()) === 1,
      );
      await actions('Manage view');
      await page.getByLabel('Rename view', { exact: true }).fill('My pipeline');
      await page.getByRole('button', { name: 'Save name', exact: true }).click();
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await page.getByRole('tab', { name: /My pipeline$/ }).waitFor();
      check('Renamed view appears in the tabs', true);
      await actions('Manage view');
      await page.getByRole('button', { name: 'Delete view', exact: true }).click();
      // Deleting asks first; while it asks, the page behind it is hidden from the role queries below.
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete view', exact: true }).click();
      await page.getByRole('alertdialog').waitFor({ state: 'hidden' });
      await page.getByRole('dialog').waitFor({ state: 'hidden' });
      await page.getByRole('tab', { name: /My pipeline$/ }).waitFor({ state: 'hidden' });
      check('Deleted personal view is removed', true);
      await actions('Export');
      await shot('menu', 'export');
      await close();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Database actions');
      check('Action sheet dismissal returns focus', true);
      // The toolbar's search is a field that is always shown. Escape empties it, and focus stays in it.
      const search = page.locator('.db-view-toolbar').getByRole('searchbox', { name: 'Search rows', exact: true });
      await search.fill('Aarav');
      await shot('table', 'search');
      await search.press('Escape');
      check(
        'Escape empties the search and keeps focus there',
        (await search.inputValue()) === '' &&
          (await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Search rows')),
      );
      await ready();
      await page.getByRole('treegrid').focus();
      await page.keyboard.press('Enter');
      const titleEditor = page.getByLabel('Name', { exact: true });
      const enterEdits = await titleEditor.waitFor({ timeout: 3000 }).then(
        () => true,
        () => false,
      );
      check('Enter on the title cell opens its editor', enterEdits);
      if (!enterEdits) {
        // Enter ticked the row's box, the first control in the title cell. Untick it and press the editor's button as
        // the grid's Enter means to, so the rest of the tour still runs.
        await page.getByRole('checkbox', { name: 'Select Aarav Shah · Brand refresh', exact: true }).uncheck();
        await page
          .locator('[data-cell="0:0"] .db-cell-edit, [data-cell="0:0"] button[aria-label^="Edit "]')
          .first()
          .evaluate((button) => button.click());
      }
      await titleEditor.fill('Aarav Shah · Brand refresh');
      await shot('table', 'editing');
      await page.keyboard.press('Escape');
      await page.getByRole('treegrid').focus();
      await page.keyboard.press('Shift+ArrowRight');
      await page.keyboard.press('Shift+ArrowDown');
      await shot('table', 'selected-range');
      check(
        'Active cell does not cover the frozen title after horizontal scroll',
        await page.getByRole('treegrid').evaluate((grid) => {
          const active = grid.querySelector('[data-cell="1:1"]');
          const title = grid.querySelector('[role="columnheader"]');
          if (!active || !title) return false;
          const cell = active.getBoundingClientRect();
          const frozen = title.getBoundingClientRect();
          if (cell.left >= frozen.right) return true;
          const x =
            Math.max(cell.left, frozen.left) +
            (Math.min(cell.right, frozen.right) - Math.max(cell.left, frozen.left)) / 2;
          return !active.contains(document.elementFromPoint(x, cell.top + cell.height / 2));
        }),
      );
      await page.getByRole('treegrid').press('Home');
      await page.getByRole('treegrid').press('Shift+F10');
      await page.getByRole('menuitem', { name: 'Add sub-item', exact: true }).waitFor();
      await shot('menu', 'row-actions');
      await page.keyboard.press('Escape');
      for (const state of ['filter', 'sort', 'group', 'settings']) {
        // Filter, Sort and Group are the toolbar's own buttons; view settings are under Database actions.
        const tool = { filter: 'Filter', sort: 'Sort', group: 'Group' }[state] ?? 'Database actions';
        await page.getByRole('button', { name: tool, exact: true }).click();
        if (state === 'settings') await page.getByRole('menuitem', { name: 'View settings', exact: true }).click();
        if (state === 'filter') await page.getByRole('button', { name: 'Add rule', exact: true }).click();
        if (state === 'sort') await page.getByRole('button', { name: 'Add sort', exact: true }).click();
        if (state === 'group') await page.getByLabel('Group by', { exact: true }).focus();
        if (state === 'settings')
          await page.getByRole('dialog').getByText('Forecast', { exact: true }).scrollIntoViewIfNeeded();
        await shot('menu', state);
        if (state === 'filter' && device === 'phone')
          check(
            'Phone filter answer uses the full condition width',
            await page.getByLabel('Rule value', { exact: true }).evaluate((input) => {
              const row = input.parentElement.getBoundingClientRect();
              const value = input.getBoundingClientRect();
              return value.width >= row.width - 2;
            }),
          );
        await close();
      }
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Properties', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Edit Status, Status', exact: true }).click();
      if (process.env.ATLAS_TOUR_ASSERT_LAYOUT === '1')
        assert.deepEqual(
          await page.locator('input[type=color]').evaluateAll((inputs) => inputs.map((input) => input.value)),
          ['#0000ff', '#ffa500', '#008000'],
        );
      await shot('menu', 'property-edit');
      await close();
      await page.getByRole('button', { name: 'Add view', exact: true }).click();
      await shot('menu', 'new-view');
      await close();
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Import CSV', exact: true }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'leads.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from('Name,Email,Amount\nNina Das,nina@example.com,45000\nDev Sethi,dev@example.com,80000'),
      });
      await page.getByLabel('Import key column').waitFor();
      await shot('menu', 'import');
      await close();
      await page.getByLabel('Choose a template', { exact: true }).click();
      await shot('menu', 'templates');
      await page.keyboard.press('ArrowDown');
      check(
        'Template menu supports arrow navigation',
        await page.evaluate(() => document.activeElement?.getAttribute('role') === 'menuitem'),
      );
      await page.keyboard.press('Escape');
      await page.getByText('Blank row', { exact: true }).waitFor({ state: 'hidden' });
      check('Escape closes template menu', !(await page.getByText('Blank row', { exact: true }).isVisible()));
      check(
        'Template dismissal returns focus',
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Choose a template'),
      );
      // A fresh route also resets any draft view controls after the menu captures.
      await show();
      await ready();
      await page.getByRole('treegrid').focus();
      await page.keyboard.press('Control+Enter');
      await page.getByRole('dialog').getByRole('button', { name: 'Open full page', exact: true }).waitFor();
      await shot('row', 'peek');
      check(
        'Peek close button is reachable',
        await page.locator('.db-row-peek [data-slot=sheet-close]').evaluate((button) => {
          const box = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }),
      );
      await close();
      check(
        'Peek dismissal returns focus to the grid',
        await page.evaluate(() => document.activeElement?.getAttribute('role') === 'treegrid'),
      );
      await show(`${base}/rows/${rows.ids[0]}`);
      await page.getByRole('button', { name: 'Edit Company', exact: true }).waitFor();
      const title = page.getByLabel('Row name', { exact: true });
      const originalTitle = await title.inputValue();
      await title.fill(`${originalTitle} draft`);
      const titleSaved = savedRows();
      await title.press('Enter');
      await titleSaved;
      await settle();
      check(
        'Row title saves with Enter',
        (await call('query', 'databases:row', { databaseId, rowId: rows.ids[0] })).values.title ===
          `${originalTitle} draft`,
      );
      await title.fill('Discard this change');
      await title.press('Escape');
      check('Row title Escape restores the saved value', (await title.inputValue()) === `${originalTitle} draft`);
      await title.fill(originalTitle);
      const titleRestored = savedRows();
      await title.press('Enter');
      await titleRestored;
      await shot('row', 'full-page', true);
      const titleBounds = await title.boundingBox();
      const notesBounds = await page.getByText('Discovery notes', { exact: true }).boundingBox();
      check('Row title and notes share the same left edge', Math.abs(titleBounds.x - notesBounds.x) <= 2);
      if (device === 'phone') {
        check(
          'Phone checkbox has a 44px label target',
          await page
            .getByRole('checkbox', { name: 'Checked', exact: true })
            .locator('..')
            .evaluate((label) => {
              const box = label.getBoundingClientRect();
              return box.width >= 44 && box.height >= 44;
            }),
        );
      }
      const checked = savedRows();
      await page.getByRole('checkbox', { name: 'Checked', exact: true }).check();
      await checked;
      check(
        'Checkbox saves its value',
        (await call('query', 'databases:row', { databaseId, rowId: rows.ids[0] })).values.checked === true,
      );
      const unchecked = savedRows();
      // The box shows the saved value, so it changes once the save is back: click, then wait for it.
      await page.getByRole('checkbox', { name: 'Checked', exact: true }).click();
      await unchecked;
      await page.getByRole('button', { name: 'Edit Company', exact: true }).click();
      await page.getByLabel('Search related rows').waitFor();
      await shot('relation', 'picker');
      await page.keyboard.press('Escape');
      // This row has no date, so its field is folded under Show N empty. The value and its pencil both read Edit Date.
      await page.getByRole('button', { name: /^Show \d+ empty$/ }).click();
      await page.getByRole('button', { name: 'Edit Date', exact: true }).first().click();
      await shot('date', 'editor');
      await page.getByRole('button', { name: /^Start: / }).press('Escape');
      await page.locator('.db-date-editor').waitFor({ state: 'hidden' });
      check('Escape closes date editor', !(await page.locator('.db-date-editor').isVisible()));
      check(
        'Date dismissal returns focus',
        await page.evaluate(() => document.activeElement?.getAttribute('aria-label') === 'Edit Date'),
      );
      await show(`${base}/rows/${rows.ids[1]}`);
      await page.getByRole('button', { name: 'Edit Date', exact: true }).first().click();
      await page.getByRole('button', { name: /^Start: / }).click();
      await page.getByRole('button', { name: 'Saturday 3 October 2026', exact: true }).click();
      const dateUpdate = savedRows();
      await page.locator('.db-date-editor').getByRole('button', { name: 'Done', exact: true }).click();
      await dateUpdate;
      await settle();
      const editedDate = (await call('query', 'databases:row', { databaseId, rowId: rows.ids[1] })).values.date;
      check(
        'Date editing preserves the end of a range',
        editedDate.start === '2026-10-03' && editedDate.end === '2026-10-04',
      );
      await page.keyboard.press('Escape');
      await call('mutation', 'databases:rowsUpdate', {
        databaseId,
        edits: [{ rowId: rows.ids[1], values: { date: { start: '2026-10-02', end: '2026-10-04' } } }],
      });
      await show();
      await ready();
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Properties', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Edit Forecast, Formula', exact: true }).click();
      await page.getByLabel('Formula expression', { exact: true }).fill('prop("Amount") +');
      // The error is said under the expression; the preview has no rows to show while it stands.
      const formulaPreview = page.getByRole('dialog').locator('[aria-live=polite]');
      await page.getByRole('dialog').getByRole('alert').filter({ hasText: 'Unknown expression' }).waitFor();
      if (process.env.ATLAS_TOUR_ASSERT_LAYOUT === '1') {
        assert.equal(await page.getByLabel('Formula expression', { exact: true }).getAttribute('aria-invalid'), 'true');
        assert(await page.getByLabel('Formula expression', { exact: true }).getAttribute('aria-describedby'));
      }
      await formulaPreview.scrollIntoViewIfNeeded();
      await shot('formula', 'error');
      await page.getByRole('dialog').getByText('Functions and syntax', { exact: true }).click();
      await page.getByRole('dialog').getByText('Functions and syntax', { exact: true }).scrollIntoViewIfNeeded();
      await shot('formula', 'help');
      await close();
      await page.getByRole('button', { name: 'Database actions', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Forms', exact: true }).click();
      await page.getByLabel('Choose a form', { exact: true }).click();
      await page.getByRole('option', { name: 'Let’s work together', exact: true }).click();
      await page.getByLabel('Question 1 label', { exact: true }).waitFor();
      await shot('form', 'builder');
      await close();
      await show(`/w/${workspaceId}/databases/${backend.databaseId}`);
      await page.getByText('No rows yet', { exact: true }).waitFor();
      await shot('database', 'empty');
      await show(`/w/${workspaceId}/databases/${wideId}`);
      await ready();
      await shot('table', 'long-text');
      const canvas = page.locator('.db-grid-canvas');
      const bounds = await canvas.boundingBox();
      await page.mouse.move(bounds.x + 80, bounds.y + 66);
      check(
        'Truncated canvas text has a full tooltip',
        ((await canvas.getAttribute('title')) ?? '').includes('A long project title'),
      );
      await show('/loading');
      await shot('database', 'loading');
      await show('/doc');
      await page.locator('.db-linked-view .db-timeline-bar').first().waitFor();
      await shot('doc', 'linked-views', true);
      await collectCaughtErrors();
      await page.goto(`http://atlas-tour.localhost/api/forms/${form.token}`);
      await page.getByLabel('Your name').waitFor();
      await shot('form', 'public', true);
      await page.getByLabel('Your name').fill('Nina Das');
      await page.getByLabel('Email address').fill('invalid-address');
      check(
        'Public form rejects invalid email before submission',
        !(await page.getByLabel('Email address').evaluate((input) => input.checkValidity())),
      );
      const answers = await page.locator('form').evaluate((form) => [...new FormData(form).entries()]);
      const invalid = await backend.http(
        new Request(`http://atlas-tour.localhost/api/forms/${form.token}`, {
          method: 'POST',
          body: new URLSearchParams(answers),
        }),
      );
      assert.equal(invalid.status, 422, 'Real engine rejects the invalid form answer');
      report.checks.push({ device, theme, name: 'Invalid answer returns HTTP 422', passed: true });
      // Render the real HTTP error document without a browser network-error diagnostic.
      await page.setContent(await invalid.text());
      await page.getByRole('alert').waitFor();
      assert.equal(await page.getByLabel('Your name').inputValue(), 'Nina Das');
      assert.equal(await page.getByLabel('Email address').getAttribute('aria-invalid'), 'true');
      await shot('form', 'invalid-answer', true);
      await context.close();
    }
  assert.equal(report.errors.length, 0, `Browser errors: ${JSON.stringify(report.errors)}`);
} catch (error) {
  report.failure = error.stack;
  if (activePage && !activePage.isClosed()) {
    await activePage
      .screenshot({ path: `${output}/tour-failure.png`, fullPage: true })
      .then(() => {
        report.failureShot = 'tour-failure.png';
      })
      .catch(() => {});
    report.failureState = await activePage
      .locator('body')
      .innerText()
      .catch(() => 'Unavailable');
  }
  throw error;
} finally {
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await writeFile(
    `${output}/README.md`,
    `# Atlas database tour — ${round}\n\n40-row CRM, real local Postgres engine, synthetic sign-in. Desktop 1365×900; phone 390×844; light and dark. No network service or production access.\n\nCommand: \`ATLAS_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54333/postgres ${process.env.ATLAS_TOUR_ASSERT_LAYOUT === '1' ? 'ATLAS_TOUR_ASSERT_LAYOUT=1 ' : ''}node --import tsx scripts/tour-databases.mjs ${round}\`\n\n${report.shots.length} screenshots. ${report.errors.length} browser errors. ${report.failure ? 'Run failed; see report.json.' : 'Run passed.'}\n\n${report.shots.map((shot) => `- [${shot}](${shot})`).join('\n')}\n${report.failureShot ? `\nAdditional failure snapshot: [${report.failureShot}](${report.failureShot}).\n` : ''}`,
  );
  await browser?.close();
  await backend?.close();
  await rm(bundle, { recursive: true, force: true });
}
