// KOB-148: choose several messages and delete them together. "Select" in a message's More actions starts choosing;
// a box on each message, the shared selection bar over the composer, a confirm, and the feed and the API agree afterwards.
export default async ({ page, url, state, settle, shot, rpc }) => {
  const stamp = Date.now().toString(36);
  const [one, two, three] = ['one', 'two', 'three'].map((n) => `Bulk ${n} ${stamp}`);
  const channelId = state.ids.channelId;
  for (const body of [one, two, three]) await rpc('mutation', 'messages:send', { channelId, body });
  const bodies = async () =>
    (await rpc('query', 'messages:list', { channelId, paginationOpts: { numItems: 20, cursor: null } })).page.map((r) => r.message.body);

  await page.goto(url(state.routes.chat));
  await settle();
  const message = (text) => page.getByRole('article').filter({ hasText: text });
  await message(one).focus();
  await page.getByRole('button', { name: `More actions: Verify Owner: ${one}` }).click();
  await page.getByRole('menuitem', { name: 'Select' }).click();

  const bar = page.getByRole('toolbar', { name: 'Selected messages' });
  await bar.getByText('1 selected').waitFor();
  if (await page.getByRole('textbox', { name: 'Message #launch' }).isVisible()) throw new Error('The composer still shows while choosing');
  await page.getByRole('checkbox', { name: `Select: Verify Owner: ${two}` }).click();
  // A click on the message itself chooses it too, and again lets it go.
  await message(three).click();
  await bar.getByText('3 selected').waitFor();
  await message(three).click();
  await bar.getByText('2 selected').waitFor();
  await shot('chat-chosen');

  await bar.getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'Delete 2 messages?' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await page.getByText('Deleted 2 messages').waitFor();
  await confirm.waitFor({ state: 'hidden' });
  await message(three).waitFor();
  if ((await message(one).count()) || (await message(two).count())) throw new Error('A deleted message is still in the feed');
  await page.getByRole('textbox', { name: 'Message #launch' }).waitFor();
  const after = await bodies();
  if (after.includes(one) || after.includes(two) || !after.includes(three)) throw new Error(`messages:list: ${JSON.stringify(after)}`);
  await shot('chat-deleted-many');

  // Clear selection and Esc each stop choosing and leave everything as it was, and a half-written message is still
  // in the composer.
  const composer = page.getByRole('textbox', { name: 'Message #launch' });
  await composer.fill(`Draft ${stamp}`);
  for (const stop of [() => bar.getByRole('button', { name: 'Clear selection' }).click(), () => page.keyboard.press('Escape')]) {
    await message(three).focus();
    await page.getByRole('button', { name: `More actions: Verify Owner: ${three}` }).click();
    await page.getByRole('menuitem', { name: 'Select' }).click();
    await bar.getByText('1 selected').waitFor();
    await page.locator('[role="menu"]').waitFor({ state: 'detached' });
    await stop();
    await bar.waitFor({ state: 'detached' });
    await composer.waitFor();
    if (await bar.count()) throw new Error('Still choosing');
    if ((await composer.inputValue()) !== `Draft ${stamp}`) throw new Error('The draft was lost while choosing');
  }
  if (!(await bodies()).includes(three)) throw new Error('Stopping deleted something');
  await composer.fill('');
};
