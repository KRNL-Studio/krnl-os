import type { CDPSession, Page } from '@playwright/test';
import { expect, settle, test } from './app';

/* Every word the app draws is in the fonts it ships. A character they lack (an arrow, a tick, a key's sign) sends
   the browser through the computer's own fonts for one that has it. On a Windows computer that has just started,
   that search held Chat still for up to a second, for the "↵" on its Send button. Use an icon or a word instead.

   The app is told it runs on Windows, since only a Mac shows ⌘, ⇧ and ↵ and only a Mac's own font has them all. */

type Node = { nodeId: number; nodeType: number; nodeName: string; nodeValue: string; children?: Node[] };

/** The text on the page drawn in a font that did not come with the app: "Send Ctrl ↵ (DejaVu Sans)". */
async function borrowed(page: Page, cdp: CDPSession, again = 5): Promise<string[]> {
  await settle(page);
  await page.evaluate(() => document.fonts.ready);
  const { root } = (await cdp.send('DOM.getDocument', { depth: -1 })) as unknown as { root: Node };
  const found: string[] = [];
  const walk = [root];
  for (let node = walk.pop(); node; node = walk.pop()) {
    walk.push(...(node.children ?? []));
    const words = (node.children ?? []).filter((c) => c.nodeType === 3).map((c) => c.nodeValue);
    if (node.nodeType !== 1 || ['SCRIPT', 'STYLE', 'TITLE'].includes(node.nodeName) || !words.join('').trim()) continue;
    const drawn = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: node.nodeId }).catch((e: Error) => {
      if (!again || !e.message.includes('Could not find node')) throw e;
    });
    // Someone else's change drew that part of the page again since it was read, so read it all once more.
    if (!drawn) return borrowed(page, cdp, again - 1);
    for (const f of drawn.fonts)
      if (!f.isCustomFont) found.push(`${words.join('').trim().slice(0, 60)} (${f.familyName})`);
  }
  return found;
}

test('every main page is drawn in the fonts the app ships', async ({ page, app }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'Win32' }));
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }),
  );
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('CSS.enable');
  const found: Record<string, string[]> = {};
  const look = async (name: string) => {
    const words = await borrowed(page, cdp);
    if (words.length) found[name] = words;
  };
  for (const [name, route] of [
    ['today', app.routes.inbox.replace(/inbox$/, 'today')],
    ...Object.entries(app.routes),
  ]) {
    await page.goto(app.url(route));
    await look(name);
  }
  await page.goto(app.url(app.routes.issues));
  await settle(page);
  await page.keyboard.press('c');
  await expect(page.getByRole('button', { name: /^Create issue/ })).toBeVisible();
  await look('new issue');
  // A table's dates, and what a row says changed.
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId: app.ids.workspaceId,
    projectId: app.ids.projectId,
    name: `Rooms ${app.stamp}`,
    properties: [
      { id: 'title', name: 'Room', type: 'title' },
      { id: 'when', name: 'When', type: 'date' },
    ],
  });
  await app.rpc('mutation', 'databases:rowsAdd', {
    databaseId,
    rows: [{ title: 'Hall', when: { start: '2026-12-02', end: '2026-12-09' } }],
  });
  await page.goto(app.url(`${app.routes.project}/databases/${databaseId}`));
  await page.getByRole('radio', { name: 'Cards' }).click();
  await expect(page.getByText('2 Dec – 9 Dec').or(page.getByText('2 Dec 2026 – 9 Dec 2026'))).toBeVisible();
  await look('a table');
  expect(found, 'text drawn in a font from the computer').toEqual({});
});
