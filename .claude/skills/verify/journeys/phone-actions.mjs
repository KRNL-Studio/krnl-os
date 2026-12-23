import assert from 'node:assert/strict';

// A question makes the Agents header available even on a fresh verify workspace with no devices.
export default async ({ page, url, state, rpc, person, shot }) => {
  const phone = page.viewportSize().width < 768;
  if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
  const { workspaceId, channelId } = state.ids;
  const { me } = await rpc('query', 'workspaces:get', { workspaceId });
  const question = '@media print or screen?';
  const inbox = await rpc('query', 'inbox:list', { workspaceId });
  if (!inbox.some((item) => item.n.preview?.endsWith(question))) {
    const bea = await person('bea');
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
    await bea.rpc('mutation', 'rooms:enter', { code: display });
    await bea.rpc('mutation', 'messages:send', { channelId, body: `<@${me._id}> ${question}`, needsReply: true });
  }
  const main = page.getByRole('main');
  const more = main.getByRole('button', { name: 'More actions', exact: true });
  const short = [];
  const checkMenu = async (names) => {
    await more.click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    await menu.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    for (const name of names) {
      // One that cannot be used here says why in its name too.
      const item = menu.getByRole('menuitem', { name: new RegExp(`^${name}`) });
      await item.waitFor();
      const { height } = await item.boundingBox();
      if (height < 44) short.push({ name, height });
    }
  };

  await page.goto(url(state.routes.agents + '?runs'));
  await main.getByText(question, { exact: true }).waitFor();
  const theme = await page.evaluate(() => document.documentElement.classList.contains('dark') ? 'dark' : 'light');
  const label = page.viewportSize().width + '-' + theme;
  await main.getByRole('button', { name: 'New agent' }).waitFor();
  if (phone) await checkMenu(['Start a run', 'Connect a device', 'History']);
  else await main.getByRole('button', { name: 'Connect a device' }).waitFor();
  await shot(label + '-agents');
  if (phone) await page.keyboard.press('Escape');

  await page.goto(url(`/w/${workspaceId}/connections`));
  const copy = 'Copy server URL';
  await main.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: copy }).waitFor();
  await shot(label + '-connections');
  assert.deepEqual(short, [], 'each action needs at least 44 px on a phone');

  // The rejected clipboard write must leave the full address available to copy by hand.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')) },
    });
  });
  await page.getByRole('menuitem', { name: copy }).click();
  const dialog = page.getByRole('dialog', { name: copy });
  await page.getByText(/Could not copy/).first().waitFor();
  assert.ok(await dialog.isVisible(), 'the copy fallback must show the address');
  const field = dialog.getByRole('textbox', { name: 'Server URL' });
  const address = url('/api/mcp');
  assert.equal(await field.inputValue(), address);
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  if (phone) await field.tap();
  else await field.click();
  assert.equal(await field.evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)), address);
  await shot(label + '-copy');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await dialog.waitFor({ state: 'hidden' });
};
