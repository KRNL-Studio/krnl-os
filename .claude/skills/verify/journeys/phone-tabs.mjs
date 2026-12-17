import assert from 'node:assert/strict';

// Run with --phone for the separate tab row. Desktop keeps its tabs in the header throughout.
export default async ({ page, url, state, shot }) => {
  const phone = page.viewportSize().width < 768;
  if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url(state.routes.chat));
  const tabs = page.getByRole('navigation', { name: 'Project pages' });
  const chat = tabs.getByRole('link', { name: 'Chat', exact: true });
  const composer = page.getByRole('textbox', { name: 'Message #launch' });
  const header = page.getByRole('navigation', { name: 'Breadcrumb' });
  await composer.waitFor();
  await chat.waitFor();
  const theme = await page.evaluate(() => document.documentElement.classList.contains('dark') ? 'dark' : 'light');
  const label = page.viewportSize().width + '-' + theme;
  assert.equal(await chat.getAttribute('aria-current'), 'page');
  assert.equal(await header.getByRole('link', { name: 'Launch' }).isVisible(), true);
  assert.equal(await page.getByRole('button', { name: 'Open navigation' }).isVisible(), phone);
  const bar = await tabs.boundingBox();
  const trail = await header.boundingBox();
  assert.equal(bar.height, 44);
  assert.equal(bar.y >= trail.y + trail.height, phone);
  assert.equal(await header.getByRole('link', { name: 'Chat', exact: true }).count(), 0);
  assert.match(await header.ariaSnapshot(), /listitem: Chat/);
  await shot(label + '-tabs');

  // Chromium has no software keyboard here. Wait for the hook to publish each new height.
  const original = page.viewportSize();
  const measured = (height) => page.waitForFunction((h) => {
    const value = document.documentElement.style.getPropertyValue('--visual-h');
    return Math.abs(parseFloat(value) - h) < 1;
  }, height);
  const visual = async (height, scale = 1) => {
    await page.evaluate(({ height, scale }) => {
      for (const [key, value] of Object.entries({ height, scale })) {
        if (height === null) delete visualViewport[key];
        else Object.defineProperty(visualViewport, key, { configurable: true, value });
      }
      visualViewport.dispatchEvent(new Event('resize'));
    }, { height, scale });
    await measured(height ?? original.height);
  };
  const checkKeyboard = async (kind) => {
    assert.equal(await tabs.isVisible(), !phone, kind);
    if (phone) {
      const box = await composer.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 480);
    }
    await shot(label + '-' + kind);
  };
  const restored = async () => {
    await chat.waitFor();
    assert.equal(await chat.getAttribute('aria-current'), 'page');
    assert.ok(await composer.evaluate((el) => el === document.activeElement));
    assert.equal(await composer.inputValue(), 'Is the launch checklist ready?');
  };
  await chat.focus();
  await visual(480);
  assert.ok(await chat.isVisible(), 'a smaller viewport alone must leave the focused tab visible');
  await visual(null);
  await composer.fill('Is the launch checklist ready?');
  assert.ok(await chat.isVisible(), 'focus alone must leave the tabs visible');
  await visual(480);
  await checkKeyboard('keyboard-visual');
  await visual(null);
  await restored();

  await page.setViewportSize({ ...original, height: 480 });
  await measured(480);
  await checkKeyboard('keyboard-layout');
  await page.setViewportSize(original);
  await measured(original.height);
  await restored();

  await visual(original.height / 1.5, 1.5);
  assert.ok(await chat.isVisible(), 'zoom with a focused field must leave the tabs visible');
  await shot(label + '-zoom');
  await visual(null);
  await restored();
  await shot(label + '-restored');

  if (phone) {
    await page.goto(url(`${state.routes.issues}/${state.ids.issueId}`));
    const back = header.getByRole('link', { name: 'Back to Issues' });
    await back.waitFor();
    for (const width of [429, 430]) {
      await page.setViewportSize({ ...original, width });
      assert.equal(await back.getByText('Issues').isVisible(), width === 430);
      await shot(width + '-' + theme + '-back');
    }
  }
};
