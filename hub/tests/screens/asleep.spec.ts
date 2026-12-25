import type { Page } from '@playwright/test';
import { expect, settle, test } from './app';

/* The page of a Mac window nobody has seen for a while ends, and comes back when the window is seen (src/shell/sleep.ts). Here the
   page plays both parts: it is told that nobody sees it, the time passes, and the app's answer is that it ended. */

/** This page in the Mac app, as far as sleeping goes. Answers a promise that is kept once it watches for the moment. */
async function onAMac(page: Page) {
  await page.addInitScript(() => {
    let hidden = false;
    const told: string[] = [];
    const answers: Record<string, unknown> = { window_sleep: true };
    Object.defineProperty(document, 'hidden', { get: () => hidden });
    Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible') });
    Object.assign(window, {
      told,
      hide() {
        hidden = true;
        document.dispatchEvent(new Event('visibilitychange'));
      },
      __KRNL_LOCAL__: { token: 'dev', name: 'Verify Owner', windowLabel: 'main-0', platform: 'macos' },
      __TAURI_INTERNALS__: {
        invoke: (command: string) => {
          told.push(command);
          return Promise.resolve(answers[command] ?? null);
        },
        transformCallback: () => 0,
        metadata: { currentWindow: { label: 'main-0' }, currentWebview: { label: 'main-0' } },
      },
    });
  });
  await page.clock.install();
  return { watches: page.waitForResponse(/\/shell\/sleep\./) };
}

type Win = Window & { told: string[]; hide(): void };
const told = (page: Page) => page.evaluate(() => (window as unknown as Win).told);

/** Nobody sees the window for an hour. Then it is seen. */
async function sleepAndWake(page: Page, { watches }: Awaited<ReturnType<typeof onAMac>>) {
  await watches;
  const again = page.waitForEvent('load');
  await page.evaluate(() => (window as unknown as Win).hide());
  await page.clock.fastForward('01:00:00');
  await again;
  await expect.poll(() => told(page)).toContain('window_woken');
}

test('a chat that slept is where it was, with the message half written and the keys in its box', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const channelId = await app.rpc('mutation', 'channels:create', { workspaceId, projectId, name: `asleep-${app.stamp}` });
  for (let i = 1; i <= 60; i++) await app.rpc('mutation', 'messages:send', { channelId, body: `The hall is ours from ${i}` });
  const mac = await onAMac(page);
  await page.goto(app.url(`${app.routes.project}/chat/${channelId}`));
  await settle(page);
  const box = page.getByRole('textbox', { name: /^Message/ });
  await box.click();
  await page.keyboard.type('Half a message');
  await page.getByText('The hall is ours from 60', { exact: true }).last().hover();
  await page.mouse.wheel(0, -900);
  const top = () => page.getByText('The hall is ours from 40', { exact: true }).last().evaluate((el) => Math.round(el.getBoundingClientRect().top));
  await expect.poll(top).toBeGreaterThan(0);
  const was = await top();

  await sleepAndWake(page, mac);
  await expect(box).toHaveValue('Half a message');
  expect(Math.abs((await top()) - was)).toBeLessThanOrEqual(1);
  await expect(box).toBeFocused();
  await page.keyboard.type(' about the hall');
  await expect(box).toHaveValue('Half a message about the hall');
});
