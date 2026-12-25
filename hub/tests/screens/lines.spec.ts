import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, settle, test, type App } from './app';

/* Words beside each other stand on one line, on every page. A button's text once kept the line of a smaller size,
   so it sat a little off the words next to it, in one place after another. */

/** Neighbours in a row whose words are one size and one font but end at different heights, and how many pairs were measured. */
const measure = () => {
  type Words = { text: string; box: DOMRect; font: string };
  const words = (node: Node): Words | undefined => {
    const all = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, (n) =>
      n.nodeValue!.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
    );
    const first = node.nodeType === Node.TEXT_NODE ? node : all.nextNode();
    const holder = first?.parentElement;
    if (!holder?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    // Words for a screen reader only are drawn in a box of one pixel.
    if (holder.closest('.sr-only')) return;
    const range = document.createRange();
    range.selectNodeContents(first!);
    // Words that wrap have no one line to share.
    const [box, ...more] = [...range.getClientRects()].filter((b) => b.width > 1);
    if (!box || more.length) return;
    const { fontSize, fontFamily } = getComputedStyle(holder);
    return { text: first!.nodeValue!.trim().slice(0, 40), box, font: `${fontSize} ${fontFamily}` };
  };
  const off = new Set<string>();
  let pairs = 0;
  for (const row of document.querySelectorAll('body *')) {
    const { display, flexDirection } = getComputedStyle(row);
    if (!/flex|grid/.test(display) || (display.includes('flex') && flexDirection.startsWith('column'))) continue;
    const found = [...row.childNodes].map(words).filter((w) => !!w);
    found.slice(1).forEach((b, i) => {
      const a = found[i]!;
      // Further apart than this they are on rows of their own.
      const apart = Math.abs(a.box.bottom - b.box.bottom);
      if (a.font !== b.font || b.box.left < a.box.right - 1 || apart > 6) return;
      pairs++;
      if (apart > 0.1)
        off.add(
          `"${a.text}" and "${b.text}" are ${apart.toFixed(2)}px apart in ${row.tagName.toLowerCase()}.${row.getAttribute('class')}`,
        );
    });
  }
  return { pairs, off: [...off] };
};

// They walk many pages, so they walk them side by side.
test.describe.configure({ mode: 'parallel' });

const sizes = { computer: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };

async function level(page: Page, app: App, routes: string[]) {
  let pairs = 0;
  for (const route of routes) {
    await page.setViewportSize(sizes.computer);
    await page.goto(app.url(route));
    await expect(page.locator('main')).toBeVisible();
    for (const [on, size] of Object.entries(sizes)) {
      await page.setViewportSize(size);
      // The page hears of its new size a moment after the window has it, and draws itself anew.
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(size.width);
      await settle(page);
      // What is still moving comes to rest, so it is asked again until it has.
      await expect.poll(async () => (await page.evaluate(measure)).off, `${route} on a ${on}`).toEqual([]);
      pairs += (await page.evaluate(measure)).pairs;
    }
  }
  return pairs;
}

test('the measure finds words off their line, and only those', async ({ page }) => {
  const row = (one: string, two: string) =>
    `<div style="display: flex; align-items: center; font: 17px/1.45 sans-serif"><a style="${one}">Apps</a><span style="${two}">Hiring</span></div>`;
  await page.setContent(row('line-height: 18px', '') + row('', '') + row('line-height: 18px', 'font-size: 15px'));
  const { pairs, off } = await page.evaluate(measure);
  expect(pairs).toBe(2);
  expect(off).toEqual([expect.stringMatching(/^"Apps" and "Hiring" are 0\.\d+px apart/)]);
});

/** Few enough in each for a slow computer. */
const places: Record<string, string[]> = {
  'the first pages of a workspace': ['today', 'inbox', 'my-issues', 'chat', 'docs', 'apps', 'agents'],
  'what a workspace remembers': ['about', 'decided', 'history', 'history/map', 'projects', 'projects/new'],
  'the settings of a workspace': ['', '/appearance', '/members', '/notifications', '/devices'].map(
    (tab) => `settings${tab}`,
  ),
  'the first pages of a project': ['', 'issues', 'issues/:issue', 'chat', 'docs', 'docs/:doc', 'boards/:board'].map(
    (path) => `p/:project/${path}`,
  ),
  'the rest of a project': ['apps', 'decided', 'changelog', 'releases', 'product-docs', 'devmode', 'settings'].map(
    (path) => `p/:project/${path}`,
  ),
};
for (const [name, paths] of Object.entries(places)) {
  test(`words side by side stand on one line on ${name}`, async ({ page, app }) => {
    const { workspaceId, projectId, issueId, docId, boardId } = app.ids;
    const ids: Record<string, string> = { ':project': projectId, ':issue': issueId, ':doc': docId, ':board': boardId };
    const routes = paths.map(
      (path) => `/w/${workspaceId}/${path.replace(/:\w+/g, (id) => ids[id]!).replace(/\/$/, '')}`,
    );
    expect(await level(page, app, routes)).toBeGreaterThan(routes.length);
  });
}

for (const template of ['hiring', 'health', 'money']) {
  test(`words side by side stand on one line in the ${template} app, its tables and a row of each`, async ({ app }) => {
    const { page, rpc } = await app.newcomer();
    const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
    const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Hall' });
    const made = await rpc('mutation', 'templates:install', { workspaceId, projectId, template });
    const file = (name: string) =>
      JSON.parse(
        readFileSync(
          new URL(`../../../krnl/crates/krnl-api/src/functions/ui_templates/${name}.json`, import.meta.url),
          'utf8',
        ),
      );
    const examples: Record<string, { columns: string[]; rows: unknown[][] }> = file(`examples/${template}`);
    const databases: { ref: string; name: string }[] = file(`${template}_v1`).databases;
    const tables: { _id: string; name: string }[] = await rpc('query', 'databases:list', { workspaceId, projectId });
    const at = `/w/${workspaceId}/p/${projectId}`;
    const routes = [`${at}/docs`, `${at}/apps`, `${at}/apps/${made.pages[0].id}`];
    for (const { ref, name } of databases) {
      const databaseId = tables.find((table) => table.name === name)!._id;
      const { columns, rows } = examples[ref]!;
      // The people in the examples are nobody here.
      const person = /^"?\[?"?u\d\b/;
      const filled = rows
        .slice(0, 30)
        .map((row) =>
          Object.fromEntries(
            columns
              .map((id, i) => [id, dated(row[i])])
              .filter(([, value]) => value !== null && !person.test(JSON.stringify(value))),
          ),
        );
      const { ids } = await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: filled });
      routes.push(`${at}/databases/${databaseId}`, `${at}/databases/${databaseId}/rows/${ids[0]}`);
    }
    expect(await level(page, app, routes)).toBeGreaterThan(routes.length);
  });
}

/** An example's day is written from today: "@-3", or "@-3T23:10/@-2T06:50". */
function dated(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('@')) return value;
  const day = (part: string) => {
    const [, days, time = ''] = /^@(-?\d+)(T.+)?$/.exec(part)!;
    const at = new Date();
    at.setDate(at.getDate() + Number(days));
    return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}${time}`;
  };
  const [start, end] = value.split('/').map(day);
  return { start, ...(end && { end }) };
}
