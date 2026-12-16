import { expect, settle, shot, test } from './app';

test('a message sent in #launch shows at once and is saved', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.chat));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'launch' })).toBeVisible();
  await expect(page.getByText('Kick-off: the launch checklist is in the Launch plan page.')).toBeVisible();

  const message = `Venue confirmed for Friday (${app.stamp})`;
  const box = page.getByRole('textbox', { name: 'Message #launch' });
  await box.fill(message);
  await box.press('Enter');
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  await expect(box).toHaveValue('');
  await shot(page, testInfo, 'chat');

  // The message is in the channel, not only on the screen, and is still there after a reload.
  await expect
    .poll(async () => {
      const feed = await app.rpc('query', 'messages:list', {
        channelId: app.ids.channelId,
        paginationOpts: { numItems: 30, cursor: null },
      });
      return feed.page.some((row: { message: { body: string } }) => row.message.body === message);
    })
    .toBe(true);
  await page.reload();
  await settle(page);
  await expect(page.getByText(message, { exact: true })).toBeVisible();
});
