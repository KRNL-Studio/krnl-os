import { expect, settle, shot, test } from './app';

test('a mention lands in the inbox live and Mark done clears it', async ({ page, app }, testInfo) => {
  const { workspaceId } = app.ids;
  const bea = await app.person('bea');
  // Start from an empty inbox, so the run does not depend on what came before.
  const open = (await app.rpc('query', 'inbox:list', { workspaceId })) as { n: { _id: string } }[];
  if (open.length) await app.rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: open.map((i) => i.n._id) });

  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Inbox' })).toBeVisible();
  await expect(page.getByText('Nothing needs you')).toBeVisible();

  // Bea mentions Verify Owner in #general while the inbox is open: the item arrives without a reload.
  const ws = await app.rpc('query', 'workspaces:get', { workspaceId });
  const general = ws.channels.find((c: { projectId?: string; name: string }) => !c.projectId && c.name === 'general');
  const words = `can you check the venue list? (${app.stamp})`;
  await bea.rpc('mutation', 'messages:send', { channelId: general._id, body: `<@${ws.me._id}> ${words}` });
  const item = 'Bea mentioned you in #general';
  await expect(page.getByText(item).first()).toBeVisible();
  await expect(page.getByText(words)).toBeVisible();
  await shot(page, testInfo, 'inbox-mention');

  // The row's actions show on hover.
  await page.getByText(words).hover();
  await page.getByRole('button', { name: `Mark done: ${item}` }).click();
  await expect(page.getByText('Nothing needs you')).toBeVisible();
  // Only this test's item: the other worker's tests may add to the same inbox meanwhile.
  expect(JSON.stringify(await app.rpc('query', 'inbox:list', { workspaceId }))).not.toContain(app.stamp);
});
