import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { mcpClient } from '../../../.claude/skills/verify/journeys/mcp-client.mjs';
import { expect, settle, shot, test, type App } from './app';

const today = (app: App) => `/w/${app.ids.workspaceId}/today`;
const waiting = (page: Page, words: string) => page.getByRole('list', { name: 'Waiting on you' }).getByRole('listitem').filter({ hasText: words });

test('the words and buttons of Today lie on clear ground, with the print beside them', async ({ page, app }, testInfo) => {
  await page.goto(app.url(today(app)));
  const column = page.locator('.today-words');
  await expect(column.getByRole('listitem').first()).toBeVisible();
  // Without the words and the day under them, only the print and the ground are left.
  const show = (visibility: string) => page.locator('.today').evaluate((el, visibility) => (el.style.visibility = visibility), visibility);
  await show('hidden');
  /** How many pixels of a part of the window are not the ground. */
  const marks = async (x: number, y: number, width: number, height: number) => {
    const picture = await page.screenshot({ clip: { x, y, width, height } });
    return page.evaluate(async (data) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
      const pen = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
      pen.drawImage(image, 0, 0);
      const { data: px } = pen.getImageData(0, 0, image.width, image.height);
      let count = 0;
      for (let i = 0; i < px.length; i += 4) if (Math.max(...[0, 1, 2].map((c) => Math.abs(px[i + c] - px[c]))) > 8) count++;
      return count;
    }, picture.toString('base64'));
  };
  for (const width of [1024, 1100, 1280, 1365, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    // The last print is stretched over the window until the one for this size is drawn. Two pictures of that are the same too.
    await expect
      .poll(() => page.locator('.living-sheet').evaluate((sheet) => {
        // With a graphics card, one at rest is a plain picture in a box as large as the canvas was.
        const print = sheet.querySelector<HTMLElement>('.living-still') ?? sheet.querySelector<HTMLCanvasElement | HTMLImageElement>(':scope > :is(canvas, img)');
        if (!print) return false;
        const [wide, high] =
          print instanceof HTMLImageElement ? [print.naturalWidth, print.naturalHeight] : print instanceof HTMLCanvasElement ? [print.width, print.height] : [print.offsetWidth, print.offsetHeight];
        return Math.abs(wide / high - innerWidth / innerHeight) < 0.01;
      }), `a print drawn for ${width}`)
      .toBe(true);
    // It has come to rest when two pictures in a row are the same.
    let last = '';
    await expect
      .poll(async () => {
        const now = (await page.screenshot()).toString('base64');
        const rests = now === last;
        last = now;
        return rests;
      })
      .toBe(true);
    const { x, y, width: wide, height } = (await column.boundingBox())!;
    expect(await marks(x, y, wide, height), `under the words at ${width}`).toBe(0);
    expect(await marks(width - 200, y, 200, height), `beside them at ${width}`).toBeGreaterThan(2000);
  }
  await show('');
  await shot(page, testInfo, 'today-clear');
});

test.describe('on a phone', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test('a question before a delete says in full what it deletes, with its buttons in reach', async ({ page, app }, testInfo) => {
    const { workspaceId, projectId } = app.ids;
    const tool = await mcpClient({ url: app.url, rpc: app.rpc, state: { ids: app.ids } }, 'Claude');
    const names = [
      `Press list for the spring launch (${app.stamp})`,
      `Every name on the press list for the spring launch, who called them, when, and what they said about it (${app.stamp})`,
      `Donaudampfschifffahrtselektrizitaeten${app.stamp}`,
    ];
    for (const title of names) {
      const [issue] = await tool('issue_add', { project: projectId, title, not_duplicate: true });
      await tool('delete_forever', { kind: 'issue', id: issue.key, confirm: issue.key });
    }

    await page.goto(app.url(today(app)));
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      for (const name of names) {
        const row = waiting(page, name);
        await expect(row).toBeVisible();
        const cut = await row.locator('.today-ask > *').evaluateAll((all) => all.filter((el) => el.scrollHeight - el.clientHeight > 1 || el.scrollWidth > innerWidth).map((el) => el.textContent));
        expect(cut, `cut at ${width}`).toEqual([]);
        for (const button of await row.getByRole('group').getByRole('button').all()) {
          await button.tap({ trial: true });
          // A page scrolls by whole pixels, so an edge can be a hair outside.
          await expect(button).toBeInViewport({ ratio: 0.99 });
        }
      }
      await shot(page, testInfo, `phone-delete-${width}`);
    }
    // A day longer than the screen scrolls to its end.
    await page.setViewportSize({ width: 320, height: 460 });
    const day = page.locator('.today-day');
    await expect(day).not.toBeInViewport();
    await page.locator('main').evaluate((main) => main.scrollTo({ top: main.scrollHeight }));
    await expect(day).toBeInViewport({ ratio: 0.99 });
    await page.setViewportSize({ width: 320, height: 844 });
    // One that is too long for the question is not allowed from the row. Its window has all of it.
    await waiting(page, names[1]).getByRole('button', { name: 'See what it sent' }).tap();
    const all = page.getByRole('dialog');
    await expect(all.getByText(names[1])).toBeVisible();
    for (const name of ['Allow once', 'No']) await expect(all.getByRole('button', { name, exact: true })).toBeInViewport({ ratio: 1 });
    await shot(page, testInfo, 'phone-delete-window');

    const asked = (await app.rpc('query', 'approvals:list', { workspaceId })) as { _id: string; about: { title: string }[] }[];
    for (const q of asked) if (q.about.some((a) => a.title.includes(app.stamp))) await app.rpc('action', 'approvals:decide', { requestId: q._id, decision: 'no' });
  });

  test('three things put away in a row leave one notice on the page, with every Undo in reach', async ({ page, app }, testInfo) => {
    const { workspaceId, projectId } = app.ids;
    const { key } = await app.rpc('mutation', 'keys:create', { workspaceId, label: `desk-${app.stamp}` });
    const agent = async (action: string, args = {}) => {
      const res = await fetch(app.url('/api/agent'), {
        method: 'POST',
        headers: { 'authorization': `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent: `codex@desk-${app.stamp}`, action, args }),
      });
      expect(res.ok, action).toBe(true);
    };
    await agent('checkin');
    const { me } = await app.rpc('query', 'workspaces:get', { workspaceId });
    const asks = ['the venue', 'the menu', 'the music'].map((thing) => `Who picks ${thing}? ${randomUUID().slice(0, 8)}`);
    for (const text of asks) await agent('post', { project: projectId, kind: 'question', to: me.name, text });

    await page.goto(app.url(today(app)));
    await settle(page);
    for (const words of asks) await waiting(page, words).getByRole('button', { name: 'Tomorrow' }).tap();
    const notices = page.locator('[data-sonner-toast][data-visible="true"]:not([data-removed="true"])');
    const more = page.getByRole('button', { name: '2 more notices' });
    await expect(more).toBeVisible();
    await expect(notices).toHaveCount(1);
    await shot(page, testInfo, 'phone-notice');
    await more.tap();
    await expect(notices).toHaveCount(3);
    await notices.getByRole('button', { name: 'Undo' }).first().tap();
    await expect(notices).toHaveCount(2);
    await expect(waiting(page, 'Who picks')).toHaveCount(1);

    // Another test needs an Inbox with nothing in it.
    const left = ((await app.rpc('query', 'inbox:list', { workspaceId })) as { n: { _id: string; preview?: string; title: string } }[]).filter((i) => asks.some((words) => `${i.n.title} ${i.n.preview}`.includes(words)));
    expect(left).toHaveLength(1);
    await app.rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: left.map((i) => i.n._id) });
  });
});
