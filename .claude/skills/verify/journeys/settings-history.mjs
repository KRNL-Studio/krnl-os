import assert from 'node:assert/strict';

// A settings change must go back if the server refuses it. The old bookmarks and the day picker work by keyboard.
export default async function verify({ page, url, state, shot }) {
  const { settings, history } = state.routes;
  await page.goto(url(settings + '/general'));
  const field = page.getByRole('textbox', { name: 'Your name' });
  await field.waitFor();
  const original = await field.inputValue();
  const message = 'You cannot change this name.';
  const refuse = async (route) => {
    const { calls } = route.request().postDataJSON();
    if (!calls.some((c) => c.path === 'users:rename')) return route.continue();
    assert.equal(calls.length, 1);
    await route.fulfill({
      json: { results: [{ status: 'error', errorMessage: message, errorData: { code: 'forbidden', message } }] },
    });
  };
  await page.route('**/api/rpc', refuse);
  try {
    await field.fill('A different name');
    await field.press('Enter');
    await page.getByText(message, { exact: true }).waitFor();
    assert.equal(await field.inputValue(), original);
    await shot('settings-refused');
  } finally {
    await page.unroute('**/api/rpc', refuse);
  }

  const size = page.viewportSize();
  await page.setViewportSize({ width: 834, height: 1112 });
  await page.goto(url(settings + '/export'));
  await page.getByText('Choose export ZIP').waitFor();
  const nav = page.getByRole('navigation', { name: 'Settings sections' });
  assert.equal(await nav.locator('[aria-current]').innerText(), 'Your data');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  assert(await page.locator('main').evaluate((el) => el.scrollWidth <= el.clientWidth), 'The ZIP picker overflows');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByText('Choose export ZIP').click()]);
  assert.equal(chooser.isMultiple(), false);
  await chooser.setFiles([]);
  await page.setViewportSize(size);

  await page.goto(url(history));
  await page.getByRole('navigation', { name: 'Private history' }).waitFor();
  const moved = await page.evaluate(async () => {
    const tools = document.querySelector('.activity-sheet nav');
    let shifted = false;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput && entry.sources.some(({ node }) => tools.contains(node))) shifted = true;
      }
    });
    observer.observe({ type: 'layout-shift', buffered: true });
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    observer.disconnect();
    return shifted;
  });
  assert.equal(moved, false, 'The History tools moved as the highlights appeared');
  const who = page.getByRole('radiogroup', { name: 'Who' });
  await who.getByRole('radio', { name: 'Everyone' }).press('ArrowRight');
  await who.getByRole('radio', { name: 'People', checked: true }).press('ArrowRight');
  await who.getByRole('radio', { name: 'AIs', checked: true }).waitFor();
  const picker = page.getByRole('button', { name: /^Pick a day/ });
  // When a month overflows, the date selected with the keyboard must come back into view.
  await page.locator('.activity-ridges').evaluate((list) => { list.scrollTop = -list.scrollHeight; });
  const before = await picker.getAttribute('aria-label');
  await picker.press('Enter');
  await page.getByRole('grid').waitFor();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Enter');
  await page.getByRole('grid').waitFor({ state: 'hidden' });
  assert.notEqual(await picker.getAttribute('aria-label'), before);
  await page.locator('.activity-ridges [aria-current][aria-label*="change"]').waitFor();
  await page.waitForFunction(() => {
    const list = document.querySelector('.activity-ridges');
    const picked = list.querySelector('[aria-current]').getBoundingClientRect();
    const box = list.getBoundingClientRect();
    return picked.top >= box.top - 1 && picked.bottom <= box.bottom + 1;
  });
  await shot('history-picked');
}
