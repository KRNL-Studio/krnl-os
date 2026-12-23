import { expect, settle, shot, test } from './app';

test('Settings switches the theme and lists the members', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.settings));
  await page.getByRole('link', { name: 'Look', exact: true }).click();
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();

  await page.getByRole('button', { name: 'Make it yours' }).last().click();
  const theme = page.getByRole('radiogroup', { name: 'Theme' });
  await theme.getByRole('radio', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await shot(page, testInfo, 'settings-dark');
  // The choice is kept for the next visit.
  await page.reload();
  await settle(page);
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await page.getByRole('button', { name: 'Make it yours' }).last().click();
  await theme.getByRole('radio', { name: 'Light', exact: true }).click();
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
  await page.getByRole('button', { name: 'Close' }).click();

  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'People', exact: true }).click();
  await expect(page.getByText('Verify Owner (you)')).toBeVisible();
  await expect(page.getByText('verify@atlas.test')).toBeVisible();
});

test('a tablet places wide controls below their description beside the settings index', async ({ page, app }) => {
  await page.setViewportSize({ width: 834, height: 1112 });
  await page.goto(app.url(app.routes.settings));
  await page.getByRole('link', { name: 'Your data' }).click();
  // The end of an export says where the file went, and has its buttons under that.
  await page.getByRole('main').getByRole('button', { name: /^Export/ }).first().click();
  const done = page.getByRole('button', { name: 'Done', exact: true });
  const row = page.locator('[data-slot="settings-row"]').filter({ has: done });
  await expect(row.getByRole('button', { name: 'Download again' })).toBeEnabled();
  const bottom = await row.locator('p.text-xs').evaluate((node) => node.getBoundingClientRect().bottom);
  expect(await done.evaluate((node) => node.getBoundingClientRect().top)).toBeGreaterThan(bottom);
});

test('settings controls keep one height across sections and viewport changes', async ({ page, app }) => {
  await page.goto(app.url(app.routes.settings + '/look'));
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  for (const width of [390, 1440, 834]) {
    await page.setViewportSize({ width, height: 900 });
    await tabs.getByRole('link', { name: 'Look', exact: true }).click();
    await page.getByRole('main').getByRole('button', { name: 'Make it yours' }).waitFor();
    const heights = await page.locator('.settings-panel [data-slot="button"]').evaluateAll((rows) =>
      rows.map((row) => row.getBoundingClientRect().height),
    );
    expect(new Set(heights).size).toBe(1);
    await tabs.getByRole('link', { name: 'Your data' }).click();
    await page.getByText('Choose export ZIP').waitFor();
    const actions = await page.locator('.settings-panel :is([data-slot="button"], [data-slot="file-picker"])').evaluateAll(
      (rows) => rows.map((row) => row.getBoundingClientRect().height),
    );
    expect(actions.length).toBeGreaterThan(3);
    expect(new Set([...heights, ...actions]).size).toBe(1);
  }
});

test('selecting a person leaves their name in line with the owner', async ({ page, app }, testInfo) => {
  await app.person('adela');
  await page.goto(app.url(app.routes.settings + '/people'));
  const owner = page.getByRole('row').filter({ hasText: 'Verify Owner' });
  const member = page.getByRole('row').filter({ hasText: 'Adela' });
  const check = member.locator('[data-slot=row-check]');
  const title = '[data-slot=row-title]';
  const aligned = async () => {
    const left = await owner.locator(title).evaluate((node) => node.getBoundingClientRect().left);
    expect(await member.locator(title).evaluate((node) => node.getBoundingClientRect().left)).toBe(left);
    const role = '[data-slot=row-persistent]';
    const edge = await owner.locator(role).evaluate((node) => node.getBoundingClientRect().right);
    expect(await member.locator(role).evaluate((node) => node.getBoundingClientRect().right)).toBe(edge);
  };
  await expect(member).toBeVisible();
  await aligned();
  await member.hover();
  await expect(check).toHaveCSS('opacity', '1');
  await aligned();
  await page.mouse.move(0, 0);
  await member.focus();
  await expect(check).toHaveCSS('opacity', '1');
  await page.keyboard.press('Space');
  await expect(check).toBeChecked();
  await aligned();
  await page.keyboard.press('Escape');
  await expect(check).not.toBeChecked();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(member).toHaveAttribute('data-phone-pick', 'true');
  await expect(check).toBeHidden();
  await aligned();
  await member.locator('[data-slot=row-menu] button').click();
  await page.getByText('Select', { exact: true }).last().click();
  await expect(check).toBeVisible();
  await expect(check).toBeChecked();
  await aligned();
  await shot(page, testInfo, 'settings-selection');
});

test('both rows of phone section buttons are centred and 44 px tall', async ({ page, app }) => {
  await page.goto(app.url(app.routes.settings));
  const tabs = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(tabs).toBeVisible();
  for (const width of [390, 834, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const sizes = await tabs.getByRole('link').evaluateAll((links) => links.map((link) => {
      const box = link.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(link);
      const label = range.getBoundingClientRect();
      return {
        height: box.height,
        top: box.top,
        centre: Math.abs((box.top + box.bottom - label.top - label.bottom) / 2),
        fits: link.scrollWidth <= link.clientWidth,
      };
    }));
    expect(sizes.every((s) => s.fits)).toBe(true);
    const rows = new Set(sizes.map((s) => s.top));
    if (width === 390) {
      expect(rows.size).toBe(2);
      expect(sizes.every((s) => s.height === 44 && s.centre <= 1)).toBe(true);
    } else {
      expect(rows.size).toBe(sizes.length);
    }
  }
});

test('a section opened from the keyboard keeps the keyboard in the list', async ({ page, app }) => {
  for (const settings of [app.routes.settings, app.routes.project + '/settings']) {
    await page.goto(app.url(settings));
    const rules = page.getByRole('navigation', { name: /ettings sections$/ }).getByRole('link', { name: 'Rules', exact: true });
    await rules.focus();
    await page.keyboard.press('Enter');
    await expect(rules).toHaveAttribute('aria-current', 'page');
    await settle(page);
    await expect(rules).toBeFocused();
  }
});

test('on a phone the interrupted export keeps its place above the resume buttons', async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.url(app.routes.settings + '/export'));
  // Keep a read in flight while the person reloads the tab.
  const gate = Promise.withResolvers<void>();
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postData()?.includes('"exports:page"')) await gate.promise;
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: 'Export workspace' }).click();
    await expect(page.getByText(/^Table 1 of /)).toBeVisible();
    await page.reload();
  } finally {
    gate.resolve();
  }
  const stopped = page.getByText(/^Stopped .+, after 0 of \d+ tables/);
  const resume = page.getByRole('button', { name: 'Resume', exact: true });
  await expect(resume).toBeEnabled();
  const bottom = await stopped.evaluate((node) => node.getBoundingClientRect().bottom);
  expect(await resume.evaluate((node) => node.getBoundingClientRect().top)).toBeGreaterThan(bottom);
});

test.describe('Settings on touch', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test('Triage help opens and closes on tap', async ({ page, app }) => {
    await page.goto(app.url(app.routes.settings + '/rules'));
    const help = page.getByRole('button', { name: 'About triage' });
    const words = page.getByText(/When this is on, an issue/);
    await help.tap();
    await expect(words).toBeVisible();
    await help.tap();
    await expect(words).toBeHidden();
  });
});
