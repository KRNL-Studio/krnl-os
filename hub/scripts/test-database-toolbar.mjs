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

async function openToolbar(t, width, layout = '') {
  const table = layout.startsWith('table');
  const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: layout === 'agents' });
  t.after(() => page.close());
  const undo = layout.includes('&undo');
  let firstTitle = 'Row 1';
  const row = (i) => ({
    _id: `row-${i}`,
    _creationTime: i,
    order: i,
    values: {
      title: i === 121 ? 'Untitled' : i === 1 ? firstTitle : `Row ${i}`,
      ...(undo && i === 1 ? { notes: 'Already set' } : {}),
    },
  });
  let added = false;
  const rows = () =>
    table
      ? Array.from({ length: 100 }, (_, index) => row(index + 1))
      : layout === 'properties'
        ? [{ ...row(1), values: { title: 'Row 1', venue: 'Two halls', notes: 'Bring chairs' } }]
        : [];
  await page.route('**/*', async (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/rpc') {
      const results = route
        .request()
        .postDataJSON()
        .calls.map(({ path: name, args }) => {
          let value = null;
          if (name === 'databases:view')
            value = {
              rows: rows(),
              total: table ? 120 + Number(added) : 1,
              cursor: table && !undo ? 'more' : null,
              groups: [],
              aggregates: {},
            };
          if (name === 'databases:rowsAdd') {
            added = true;
            value = { batchId: 'add', ids: ['row-121'] };
          }
          if (name === 'databases:row' && added) value = row(121);
          if (undo && name === 'databases:row' && args.rowId === 'row-1') value = row(1);
          if (undo && name === 'databases:rowsUpdate') {
            const title = args.edits[0].values.title;
            const changed = typeof title === 'string' && title !== firstTitle;
            if (changed) firstTitle = title;
            value = { batchId: changed ? 'rename' : 'unchanged', changed };
          }
          if (undo && name === 'databases:undo') {
            const changed = args.batchId === 'rename';
            if (changed) firstTitle = 'Row 1';
            value = { cursor: null, restored: Number(changed), conflicts: 0 };
          }
          if (name === 'filesAccess:copyBatch') value = ['destination'];
          const changes = undo ? [{ topic: 'test', tables: ['databaseRows'] }] : undefined;
          return { status: 'success', value, deps: changes, writes: changes };
        });
      return route.fulfill({ json: { results } });
    }
    const file = path.join(assets, pathname.startsWith('/assets/') ? pathname : entry);
    return route.fulfill({ path: file });
  });
  await page.goto(`https://krnl.test/toolbar${layout ? `?${layout}` : ''}`);
  return page;
}

for (const width of [1100, 390]) {
  test(`Add property returns focus to Display at ${width}px`, async (t) => {
    const page = await openToolbar(t, width);
    // A view's properties sit in Display (spec 3.5), so Display is where focus comes back to.
    const properties = page.getByRole('button', { name: 'Display', exact: true });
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
  await page.getByRole('button', { name: 'Display', exact: true }).click();
  await page.getByRole('button', { name: 'Add property', exact: true }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: 'Back to properties', exact: true }).click({ timeout: 5000 });
  await expect(editor.getByRole('heading', { name: 'Properties', exact: true })).toBeVisible();
});

test('the filter summary reads correctly when one row out of one matches', async (t) => {
  const page = await openToolbar(t, 1100);
  await page.getByRole('button', { name: 'Filter, 1 rule', exact: true }).click();
  await expect(page.locator('.db-panel-foot')).toHaveText(/1 of 1 row/);
});

test('New scrolls to and edits a title past the currently loaded rows', async (t) => {
  const page = await openToolbar(t, 1100, 'table');
  const grid = page.getByRole('treegrid');
  await expect(grid).toBeVisible();
  await page.getByRole('button', { name: 'New', exact: true }).click();
  const title = grid.getByRole('textbox', { name: 'Name' });
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport();
  await expect(title).toHaveValue('Untitled');
  await page.keyboard.type('New record');
  await expect(title).toHaveValue('New record');
});

for (const key of ['Enter', 'Escape']) {
  test(`finishing a filtered new row with ${key} clears its temporary reveal`, async (t) => {
    const page = await openToolbar(t, 1100, 'table&filtered');
    const grid = page.getByRole('treegrid');
    await expect(grid).toBeVisible();
    await page.getByRole('button', { name: 'New', exact: true }).click();
    const title = grid.getByRole('textbox', { name: 'Name' });
    await expect(title).toBeFocused();
    const revealed = grid.locator('[id$="-row-121-title"]');
    await expect(revealed).toHaveCount(1);
    let nextPage = false;
    page.on('request', (request) => {
      if (
        request.url().endsWith('/api/rpc') &&
        request
          .postDataJSON()
          .calls.some((call) => call.path === 'databases:view' && call.args.request.cursor === 'more')
      )
        nextPage = true;
    });
    if (key === 'Enter') await page.keyboard.type('Named record');
    await page.keyboard.press(key);
    await expect(grid).toBeFocused();
    await expect(revealed).toHaveCount(0);
    await expect.poll(() => nextPage).toBe(true);
  });
}

for (const [width, layout] of [
  [390, 'table'],
  [1100, 'table&hidden'],
]) {
  test(`new row peek selects Untitled at ${width}px (${layout})`, async (t) => {
    const page = await openToolbar(t, width, layout);
    await page.getByRole('button', { name: width < 768 ? 'New row' : 'New', exact: true }).click();
    const title = page.getByRole('dialog', { name: 'Row page' }).getByRole('textbox', { name: 'Row name' });
    await expect(title).toBeFocused();
    await expect(title).toHaveValue('Untitled');
    await page.keyboard.type('Named record');
    await expect(title).toHaveValue('Named record');
  });
}

test('toolbar Undo reverts a peek rename after an unchanged property edit', async (t) => {
  const page = await openToolbar(t, 1100, 'table&undo');
  const grid = page.getByRole('treegrid');
  const peek = page.getByRole('dialog', { name: 'Row page' });
  const title = peek.getByRole('textbox', { name: 'Row name' });
  const openFirst = async () => {
    await grid.focus();
    await grid.getByRole('button', { name: 'Open', exact: true }).click();
  };
  const update = () =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/rpc') &&
        response
          .request()
          .postDataJSON()
          .calls.some((call) => call.path === 'databases:rowsUpdate'),
    );
  await openFirst();
  await expect(title).toHaveValue('Row 1');
  await title.fill('Renamed in peek');
  await Promise.all([update(), title.press('Enter')]);
  await peek.getByRole('button', { name: 'Edit Notes' }).click();
  const notes = peek.getByRole('textbox', { name: 'Notes' });
  await expect(notes).toHaveValue('Already set');
  await Promise.all([update(), notes.press('Enter')]);
  await expect(title).toHaveValue('Renamed in peek');
  await peek.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Database actions' }).click();
  await page.getByRole('menuitem', { name: 'Undo last change' }).click();
  await openFirst();
  await expect(title).toHaveValue('Row 1');
});

test('one click opens the picker in an unfocused database block', async (t) => {
  const page = await openToolbar(t, 1100, 'doc');
  await page.getByRole('button', { name: /Link existing database/ }).click();
  await expect(page.getByRole('textbox', { name: 'Find a database' })).toBeFocused();
});

// A narrow list row names its first two set values on a second line; it no longer scrolls sideways (listFields.ts).
// The rows' own line is looked for inside the Rows list, as the wide list's label row has the same class.
test('at phone width a list row names its first two set values and never scrolls sideways', async (t) => {
  const page = await openToolbar(t, 390, 'properties');
  const line = page.locator('[aria-label="Rows"] .db-list-properties');
  await expect(line.getByText('Venue', { exact: true })).toBeVisible();
  await expect(line.getByText('Two halls', { exact: true })).toBeVisible();
  await expect(line.getByText('Notes', { exact: true })).toBeVisible();
  await expect(line.getByText('Bring chairs', { exact: true })).toBeInViewport();
  // City and Contact are empty, so they are left out, and the labels row is only for a wide list.
  await expect(line.getByText('City', { exact: true })).toHaveCount(0);
  await expect(page.locator('.db-list-head')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('a wide list labels its columns once, and each value sits under its label', async (t) => {
  const page = await openToolbar(t, 1100, 'properties');
  const labels = page.locator('.db-list-head .db-list-properties > span');
  const values = page.locator('[aria-label="Rows"] .db-list-properties > .db-fields');
  await expect(labels).toHaveText(['City', 'Contact', 'Venue', 'Notes']);
  await expect(values).toHaveCount(4);
  for (let i = 0; i < 4; i++) {
    const [label, value] = [await labels.nth(i).boundingBox(), await values.nth(i).boundingBox()];
    expect(Math.abs(label.x - value.x)).toBeLessThan(1);
  }
  await expect(values.nth(2)).toContainText('Two halls');
});

test('both device run limit checkboxes extend their tap targets past the visible squares', async (t) => {
  const page = await openToolbar(t, 390, 'agents');
  for (const name of ['Priya on Studio', 'Priya can message your running sessions on Studio']) {
    // The label names the box (RunLimitsDialog), so it is found by that name.
    const checkbox = page.getByRole('checkbox', { name, exact: true });
    await checkbox.scrollIntoViewIfNeeded();
    const target = await checkbox.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const area = getComputedStyle(element, '::after');
      return {
        width: rect.width - parseFloat(area.left) - parseFloat(area.right),
        height: rect.height - parseFloat(area.top) - parseFloat(area.bottom),
        x: rect.x + rect.width / 2,
        y: rect.y - 5,
      };
    });
    expect(target.width).toBeGreaterThanOrEqual(24);
    expect(target.height).toBeGreaterThanOrEqual(24);
    await page.touchscreen.tap(target.x, target.y);
    await expect(checkbox).toHaveAttribute('aria-checked', 'true');
  }
});

test('the document editor pastes an image with the destination attachment ID', async (t) => {
  const page = await openToolbar(t, 1100, 'paste');
  const editor = page.locator('[aria-label="Document content"]');
  await editor.getByText('Database notes').click();
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/html', '<img src="atlas://file/source" alt="Copied image">');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        let url;
        window.documentEditor.forEachBlock((block) => {
          if (block.type === 'image') url = block.props.url;
          return !url;
        });
        return url;
      }),
    )
    .toBe('atlas://file/destination');
});
