import assert from 'node:assert/strict';

// Run with --phone for the separate tab row. Desktop keeps its tabs in the header throughout.
export default async ({ page, url, state, settle, shot }) => {
  const phone = page.viewportSize().width < 768;
  if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url(state.routes.chat));
  await settle();
  const theme = await page.evaluate(() => document.documentElement.classList.contains('dark') ? 'dark' : 'light');
  const label = page.viewportSize().width + '-' + theme;
  const tabs = page.getByRole('navigation', { name: 'Project pages' });
  const chat = tabs.getByRole('link', { name: 'Chat', exact: true });
  const composer = page.getByRole('textbox', { name: 'Message #launch' });
  const header = page.getByRole('navigation', { name: 'Breadcrumb' });
  await composer.waitFor();
  assert.equal(await chat.getAttribute('aria-current'), 'page');
  assert.equal(await header.getByRole('link', { name: 'Launch' }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Open navigation' }).isVisible(), phone);
  const bar = await tabs.boundingBox();
  const trail = await header.boundingBox();
  assert.equal(bar.height, 44);
  assert.equal(bar.y >= trail.y + trail.height, phone);
  await shot(label + '-tabs');

  // Headless Chromium has no software keyboard. Change only the visual viewport and let the app react.
  const resize = async (height) => {
    await page.evaluate((value) => {
      if (value === null) delete visualViewport.height;
      else Object.defineProperty(visualViewport, 'height', { configurable: true, value });
      visualViewport.dispatchEvent(new Event('resize'));
    }, height);
    await page.waitForFunction((open) => document.documentElement.hasAttribute('data-keyboard') === open, height !== null);
  };
  await chat.focus();
  await resize(480);
  assert.ok(await chat.isVisible(), 'a smaller viewport alone must leave the focused tab visible');
  await resize(null);
  await composer.fill('Is the launch checklist ready?');
  assert.ok(await chat.isVisible(), 'focus alone must leave the tabs visible');
  await resize(480);
  assert.equal(await tabs.isVisible(), !phone);
  if (phone) {
    const box = await composer.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= 480);
  }
  await shot(label + '-keyboard');
  await resize(null);
  await chat.waitFor();
  assert.equal(await chat.getAttribute('aria-current'), 'page');
  assert.ok(await composer.evaluate((el) => el === document.activeElement));
  assert.equal(await composer.inputValue(), 'Is the launch checklist ready?');
  await shot(label + '-restored');
};
