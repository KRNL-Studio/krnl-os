import assert from 'node:assert/strict';

// The bar leaves room for typing on a phone, and its Chat button leads to the list of channels. The project's tabs stand over the list.
export default async ({ page, url, state, shot }) => {
  const phone = page.viewportSize().width < 768;
  if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url(state.routes.chat));
  const index = page.getByRole('region', { name: 'Chat index' });
  const tab = page.getByRole('navigation', { name: 'Launch pages' }).getByRole('link', { name: 'Chat', exact: true });
  const composer = page.getByRole('textbox', { name: 'Message #launch' });
  const rail = page.locator('[data-slot=rail]');
  const search = phone ? page.getByRole('button', { name: 'Back to list' }) : rail.getByRole('button', { name: 'Find', exact: true });
  const bar = page.locator('.phone-bar');
  await composer.waitFor();
  if (phone) {
    await bar.waitFor();
    assert.deepEqual((await bar.innerText()).split('\n').filter(Boolean), ['Today', 'Inbox', 'Projects', 'Chat', 'Find']);
  }
  // A link opens its channel. The list is one step back from it, and beside it on a computer.
  if (phone) await search.click();
  await index.getByRole('heading', { level: 1, name: 'Chat' }).or(index.getByText('Chat', { exact: true })).first().waitFor();
  assert.equal(await tab.getAttribute('aria-current'), 'page');
  assert.equal(await bar.isVisible(), phone);
  assert.equal(await rail.isVisible(), !phone);
  const theme = await page.evaluate(() => document.documentElement.dataset.themeId);
  const label = page.viewportSize().width + '-' + theme;
  await shot(label + '-index');
  await index.getByText('launch', { exact: true }).click();
  await composer.waitFor();
  assert.equal(await bar.isVisible(), phone);
  assert.equal(await index.isVisible(), !phone);
  const channel = page.getByRole('heading', { level: 1, name: /^launch/ });
  await channel.waitFor();
  await shot(label + '-channel');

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
    assert.equal(await rail.isVisible(), !phone, kind);
    assert.equal(await bar.isVisible(), false, kind);
    if (phone) {
      const box = await composer.boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= 480);
    }
    await shot(label + '-' + kind);
  };
  const restored = async () => {
    await search.waitFor();
    assert.equal(await bar.isVisible(), phone);
    assert.ok(await channel.isVisible());
    assert.ok(await composer.evaluate((el) => el === document.activeElement));
    assert.equal(await composer.inputValue(), 'Is the launch checklist ready?');
  };
  await search.focus();
  await visual(480);
  assert.ok(await search.isVisible(), 'a smaller viewport alone must leave the focused control visible');
  await visual(null);
  await composer.fill('Is the launch checklist ready?');
  assert.ok(await search.isVisible(), 'focus alone must leave the page controls visible');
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
  assert.ok(await search.isVisible(), 'zoom with a focused field must leave the page controls visible');
  await shot(label + '-zoom');
  await visual(null);
  await restored();
  await shot(label + '-restored');

  if (phone) {
    await page.goto(url(`${state.routes.issues}/${state.ids.issueId}`));
    const back = page.getByRole('button', { name: 'Close issue' });
    // The issue is here once its sentence is.
    await page.getByRole('button', { name: /^Status: / }).first().waitFor();
    for (const width of [429, 430]) {
      await page.setViewportSize({ ...original, width });
      await page.waitForFunction((w) => innerWidth === w, width);
      assert.ok((await back.boundingBox()).height >= 44);
      await shot(width + '-' + theme + '-back');
    }
    await back.click();
    await page.getByRole('group', { name: 'Issues' }).waitFor();
  }
};
