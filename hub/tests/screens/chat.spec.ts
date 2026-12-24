import { expect, settle, shot, test } from './app';

test('a message sent in #launch shows at once and is saved', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.chat));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'launch' })).toBeVisible();
  await expect(page.getByText('Kick-off: the launch checklist is in the Launch plan page.', { exact: true })).toBeVisible();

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

test('Up in an empty box edits my last message, and typing goes on from its end', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const channelId = await app.rpc('mutation', 'channels:create', { workspaceId, projectId, name: `doors-${app.stamp}` });
  await app.rpc('mutation', 'messages:send', { channelId, body: 'Doors open at six' });
  await page.goto(app.url(`${app.routes.project}/chat/${channelId}`));
  await expect(page.getByText('Doors open at six').last()).toBeVisible();
  await page.getByRole('textbox', { name: /^Message/ }).press('ArrowUp');
  const words = page.locator('.msg-editor').getByRole('textbox');
  await expect(words).toBeFocused();
  await page.keyboard.type(' sharp');
  await expect(words).toHaveValue('Doors open at six sharp');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await app.rpc('query', 'messages:list', { channelId, paginationOpts: { numItems: 1, cursor: null } })).page[0].message.body).toBe('Doors open at six sharp');
});

test('a thread uses the whole page beside the tablet index and keeps the channel draft', async ({ page, app }) => {
  const channelId = app.ids.channelId;
  const body = `Opening time ${app.stamp}`;
  const parentId = await app.rpc('mutation', 'messages:send', { channelId, body });
  await app.rpc('mutation', 'messages:send', { channelId, parentId, body: 'Doors open at four' });
  await page.setViewportSize({ width: 834, height: 1112 });
  await page.goto(app.url(app.routes.chat));
  const composer = page.getByRole('textbox', { name: 'Message #launch' });
  await composer.fill('Check with the venue');
  await page.locator('[data-message]').filter({ hasText: body }).locator('[data-replies]').click();
  const thread = page.locator('[data-thread-panel]');
  await expect(thread.getByText('Doors open at four')).toBeVisible();
  await expect(composer).toBeHidden();
  await expect(page.locator('.shell-index')).toBeVisible();
  await thread.getByRole('button', { name: 'Close thread' }).click();
  await expect(composer).toHaveValue('Check with the venue');
});

test('the list of threads has the ones from long ago too', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const channelId = await app.rpc('mutation', 'channels:create', { workspaceId, name: `threads ${app.stamp}` });
  const say = (body: string, parentId?: string): Promise<string> => app.rpc('mutation', 'messages:send', { channelId, body, parentId });
  const first = await say('Thread 1');
  await say('An answer', first);
  for (let i = 2; i <= 22; i++) await say('An answer', await say(`Thread ${i}`));
  // More than a channel opens with, so no thread is among the messages on the page.
  for (let i = 1; i <= 41; i++) await say(`Message ${i}`);
  await page.goto(app.url(`/w/${workspaceId}/chat/${channelId}`));
  const threads = page.getByRole('grid', { name: 'Channels and threads' }).getByText(/^Thread \d+$/);
  await expect(threads).toHaveCount(20);
  await expect(threads.first()).toHaveText('Thread 22');
  const more = page.getByRole('button', { name: 'Show more' });
  await more.click();
  await expect(threads).toHaveCount(22);
  await expect(more).toBeHidden();
  // An answer in the oldest one brings it to the front.
  await say('Another answer', first);
  await expect(threads.first()).toHaveText('Thread 1');
  await threads.first().click();
  await expect(page.locator('[data-thread-panel]').getByText('Another answer')).toBeVisible();
});

test('on a phone a link to a channel opens the channel, and Chat in the bar shows the list', async ({ page, app }) => {
  const { workspaceId, projectId, channelId } = app.ids;
  const { channels } = await app.rpc('query', 'workspaces:get', { workspaceId });
  const general = channels.find((c: { projectId?: string }) => !c.projectId)._id;
  await page.setViewportSize({ width: 390, height: 844 });
  const box = page.getByRole('textbox', { name: /^Message #/ });
  const list = page.getByRole('grid', { name: 'Channels and threads' });
  for (const at of [`/w/${workspaceId}/p/${projectId}/chat/${channelId}`, `/w/${workspaceId}/chat/${general}`]) {
    // From somewhere else in the app, and as a link somebody was sent.
    await page.goto(app.url(`/w/${workspaceId}/today`));
    await settle(page);
    await page.goto(app.url(at));
    await expect(box, at).toBeVisible();
    await expect(list, at).toBeHidden();
  }
  await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Chat' }).click();
  await expect(list).toBeVisible();
  await expect(box).toBeHidden();
  await list.getByText('general', { exact: true }).click();
  await expect(box).toBeVisible();
});

test('the sidebar marks Chat on every channel of the workspace', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const other = await app.rpc('mutation', 'channels:create', { workspaceId, name: `marked ${app.stamp}` });
  const chat = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Chat' });
  for (const at of ['chat', `chat/${other}`]) {
    await page.goto(app.url(`/w/${workspaceId}/${at}`));
    await expect(chat, at).toHaveAttribute('aria-current', 'page');
  }
});

for (const theme of ['mixed', 'plain'])
  test(`on a phone the message box stands on the bar at the bottom, in the ${theme} theme`, async ({ page, app }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript((id) => localStorage.setItem('atlas.theme', id), theme);
    await page.goto(app.url(app.routes.chat));
    const send = page.getByRole('button', { name: 'Send', exact: true });
    await expect(send).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('data-art', theme === 'plain' ? 'off' : 'quiet');
    const bar = (await page.getByRole('navigation', { name: 'Workspace navigation' }).boundingBox())!;
    const box = (await send.boundingBox())!;
    expect(bar.y - box.y - box.height).toBeLessThan(24);
  });

for (const width of [1365, 390])
  test(`Escape or Back stops choosing messages, and keeps the channel and the draft, at ${width} px`, async ({ page, app }) => {
    const { workspaceId, projectId } = app.ids;
    const inProject = await app.rpc('mutation', 'channels:create', { workspaceId, projectId, name: `pick-${width}-${app.stamp}` });
    const { channels } = await app.rpc('query', 'workspaces:get', { workspaceId });
    const general = channels.find((c: { projectId?: string }) => !c.projectId)._id;
    await page.setViewportSize({ width, height: 844 });
    for (const [channelId, place] of [[general, ''], [inProject, `/p/${projectId}`]]) {
      const body = `Chairs ${width} ${app.stamp}`;
      await app.rpc('mutation', 'messages:send', { channelId, body });
      await page.goto(app.url(`/w/${workspaceId}${place}/chat/${channelId}`));
      const box = page.getByRole('textbox', { name: /^Message #/ });
      await box.fill('Forty of them');
      const message = page.locator('[data-message]').filter({ hasText: body });
      await message.focus();
      await page.getByRole('button', { name: `More actions: Verify Owner: ${body}` }).click();
      await page.getByRole('menuitem', { name: 'Select' }).click();
      const bar = page.getByRole('toolbar', { name: 'Selected messages' });
      await expect(bar.getByText('1 selected')).toBeVisible();
      await expect(page.getByRole('menu')).toHaveCount(0);
      const at = page.url();
      const stays = async () => {
        await expect(bar).toHaveCount(0);
        await expect(box).toHaveValue('Forty of them');
        await expect(message).toBeVisible();
        expect(page.url()).toBe(at);
        expect(await page.evaluate(() => !!document.activeElement?.closest('.shell-index'))).toBe(false);
      };
      await page.keyboard.press('Escape');
      await stays();
      const back = page.getByRole('button', { name: 'Back to list' });
      if (width === 390) {
        await message.focus();
        await page.getByRole('button', { name: `More actions: Verify Owner: ${body}` }).click();
        await page.getByRole('menuitem', { name: 'Select' }).click();
        await expect(bar).toBeVisible();
        await back.click();
        await stays();
      }
      await box.fill('');
    }
  });

test('a message sent with no network says why, stays in the box, and goes once there is one', async ({ page, context, app }) => {
  await page.goto(app.url(app.routes.chat));
  await settle(page);
  const box = page.getByRole('textbox', { name: 'Message #launch' });
  const message = `On the train (${app.stamp})`;
  await context.setOffline(true);
  await box.fill(message);
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeDisabled();
  await expect(send).toHaveAccessibleDescription("You're offline");
  await box.press('Enter');
  await expect(page.getByText('You are offline. Your message is still in the box.')).toBeVisible();
  await expect(box).toHaveValue(message);
  await context.setOffline(false);
  await box.press('Enter');
  await expect(box).toHaveValue('');
  await expect(page.getByRole('log').getByText(message, { exact: true })).toHaveCount(1);
});

test('on a phone a longer message has the whole width of the box, and the actions of one are not over its words', async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.url(app.routes.chat));
  const box = page.getByRole('textbox', { name: 'Message #launch' });
  const [composer, send] = [page.locator('.chat-write [data-composer]'), page.getByRole('button', { name: 'Send', exact: true })];
  const widths = async () => ({ text: (await box.boundingBox())!.width, all: (await composer.boundingBox())!.width });
  const short = await widths();
  expect(short.text).toBeLessThan(short.all - 100);
  await box.fill('Can you check the names against the list before we fold the programme?');
  const long = await widths();
  expect(long.text).toBeGreaterThan(long.all - 30);
  // The buttons are under it, at the end.
  const [text, button] = [(await box.boundingBox())!, (await send.boundingBox())!];
  expect(button.y).toBeGreaterThanOrEqual(text.y + text.height - 1);
  await send.click();
  const row = page.locator('.msg', { hasText: 'Can you check the names' }).last();
  await expect(row).toBeVisible();
  await row.locator('p').first().click();
  const tools = (await row.locator('.msg-tools').boundingBox())!;
  expect(tools.y + tools.height).toBeLessThanOrEqual((await row.locator('p').first().boundingBox())!.y + 2);
});

test('the message box grows with its words up to a limit, by the style sheet alone', async ({ page, app }) => {
  await page.goto(app.url(app.routes.chat));
  const box = page.getByRole('textbox', { name: 'Message #launch' });
  await expect(box).toBeVisible();
  const height = async () => Math.round((await box.boundingBox())!.height);
  const one = await height();
  await box.fill('One line\nand another\nand a third');
  const three = await height();
  expect(three).toBeGreaterThan(one * 1.6);
  await box.fill('A line\n'.repeat(40));
  expect(await height()).toBe(240);
  await box.fill('');
  expect(await height()).toBe(one);
  // Measured by hand, every key and every page with a box would lay the whole page out once more.
  expect(await box.evaluate((el) => (el as HTMLTextAreaElement).style.height)).toBe('');
});

test('Escape lets go of the messages chosen before it steps back to the channels', async ({ page, app }) => {
  const body = `To be chosen ${app.stamp}`;
  await app.rpc('mutation', 'messages:send', { channelId: app.ids.channelId, body });
  await page.goto(app.url(app.routes.chat));
  const message = page.getByRole('article').filter({ hasText: body });
  await message.focus();
  await message.getByRole('button', { name: /^More actions/ }).click();
  await page.getByRole('menuitem', { name: 'Select' }).click();
  const bar = page.getByRole('toolbar', { name: 'Selected messages' });
  await expect(bar.getByText('1 selected')).toBeVisible();
  await expect(message).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await expect(message).toBeFocused();
  await expect(page.getByRole('textbox', { name: 'Message #launch' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.shell-index [data-active]')).toBeFocused();
});
