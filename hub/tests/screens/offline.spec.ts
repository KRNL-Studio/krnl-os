import { expect, shot, test } from './app';

for (const width of [1440, 390]) {
  test.describe(`saving at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width === 390 });

    test('an issue stays in the form offline and saves once after reconnecting', async ({
      page,
      context,
      app,
    }, testInfo) => {
      await page.goto(app.url(app.routes.issues));
      await page.getByRole('main').getByRole('button', { name: 'New issue', exact: true }).click();
      const form = page.getByRole('dialog', { name: 'New issue' });
      const title = form.getByPlaceholder('Issue title');
      const save = form.getByRole('button', { name: /^Create issue/ });
      const words = `Offline issue ${app.stamp}`;
      await title.fill(words);
      await expect(save).toBeEnabled();
      await context.setOffline(true);
      await expect(save).toBeDisabled();
      await expect(save).toHaveAccessibleDescription("You're offline");
      if (width === 390) {
        // A tap says why. Nothing on the page moves when the network drops.
        await save.tap({ force: true });
        await expect(page.locator('[data-sonner-toast]').filter({ hasText: "You're offline" })).toBeVisible();
      } else {
        await save.hover();
        await expect(page.locator('[data-hint]:visible')).toHaveText("You're offline");
      }
      await shot(page, testInfo, 'offline-issue-' + width);
      await title.press('Control+Enter');
      await expect(title).toHaveValue(words);
      await context.setOffline(false);
      await expect(save).toBeEnabled();
      await save.click();
      await expect(form).toBeHidden();
      await expect
        .poll(async () => {
          const list = await app.rpc('query', 'issues:list', { projectId: app.ids.projectId });
          return list.rows.filter((r: { issue: { title: string } }) => r.issue.title === words).length;
        })
        .toBe(1);
    });
  });
}

test('the first row of a table and the empty chat box are grey offline', async ({ page, context, app }) => {
  const w = app.ids.workspaceId;
  const id = await app.rpc('mutation', 'databases:create', { workspaceId: w, projectId: app.ids.projectId, name: `Rows ${app.stamp}` });
  await page.goto(app.url(`/w/${w}/p/${app.ids.projectId}/databases/${id._id ?? id}`));
  const rows = page.getByRole('main').getByRole('button', { name: /^New( row)?$/ });
  await expect(rows).toHaveCount(2);
  await context.setOffline(true);
  for (const row of await rows.all()) await expect(row).toHaveAccessibleDescription("You're offline");
  await context.setOffline(false);
  await page.goto(app.url(app.routes.chat));
  const send = page.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toHaveCSS('opacity', '1');
  await context.setOffline(true);
  await expect(send).not.toHaveCSS('opacity', '1');
  await context.setOffline(false);
  await expect(send).toHaveCSS('opacity', '1');
});

test('project settings keep unsaved fields on blur and allow a retry', async ({ page, context, app }) => {
  const id = await app.rpc('mutation', 'projects:create', {
    workspaceId: app.ids.workspaceId,
    name: `Draft ${app.stamp}`,
  });
  await page.goto(app.url(`/w/${app.ids.workspaceId}/p/${id}/settings`));
  const name = page.getByRole('textbox', { name: 'Name', exact: true });
  const about = page.getByRole('textbox', { name: 'Description' });
  await expect(name).toBeVisible();
  await context.setOffline(true);
  const colour = page.getByRole('radio', { name: 'Purple' });
  await expect(colour).toBeDisabled();
  await expect(colour).toHaveAccessibleDescription("You're offline");
  await name.fill('Keep this title');
  await name.press('Enter');
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: "You're offline" }).first()).toBeVisible();
  await about.fill('Keep these notes');
  await about.blur();
  await expect(name).toHaveValue('Keep this title');
  await expect(about).toHaveValue('Keep these notes');
  await context.setOffline(false);
  await name.press('Enter');
  await about.focus();
  await about.blur();
  await expect
    .poll(async () => {
      const w = await app.rpc('query', 'workspaces:get', { workspaceId: app.ids.workspaceId });
      return w.projects.find((p: { project: { _id: string } }) => p.project._id === id)?.project;
    })
    .toMatchObject({ name: 'Keep this title', description: 'Keep these notes' });
});

test('an unresponsive home leaves the page readable and allows a retry', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.settings + '/rules'));
  const triage = page.getByRole('switch', { name: 'Triage' });
  await expect(triage).toBeEnabled();
  await page.evaluate(() => {
    const original = window.fetch;
    window.fetch = async (req, options) => {
      if (String(req).includes('/api/')) throw new TypeError('Failed to fetch');
      return original(req, options);
    };
    window.addEventListener(
      'restore-home',
      () => {
        window.fetch = original;
      },
      { once: true },
    );
    window.dispatchEvent(new Event('online'));
  });
  const retry = page.locator('[data-slot=not-answering-bar]').getByRole('button', { name: 'Try again' });
  await expect(retry).toBeVisible();
  await expect(triage).toBeDisabled();
  await expect(triage).toHaveAccessibleDescription('Cannot reach the server');
  await expect(page.getByText(/Unassigned issues from AIs/)).toBeVisible();
  await triage.focus();
  await expect(page.locator('[data-hint]:visible')).toHaveText('Cannot reach the server');
  await shot(page, testInfo, 'home-unavailable');
  await retry.click();
  await expect(page.getByText('Still no answer. We’ll keep trying.')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('restore-home')));
  await expect(triage).toBeEnabled();
});

test('a project already in the archive explains why Archive is unavailable', async ({ page, app }) => {
  const id = await app.rpc('mutation', 'projects:create', {
    workspaceId: app.ids.workspaceId,
    name: 'Past ' + app.stamp,
  });
  await app.rpc('mutation', 'projects:update', { projectId: id, status: 'archived' });
  await page.goto(app.url(`/w/${app.ids.workspaceId}/p/${id}/settings/danger`));
  const archive = page.getByRole('button', { name: 'Archive', exact: true });
  await expect(archive).toBeDisabled();
  await expect(archive).toHaveAccessibleDescription('Already archived');
});

test('Find explains why a new doc or canvas needs the connection', async ({ page, context, app }) => {
  await page.goto(app.url(app.routes.inbox));
  await expect(page.getByRole('main')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  const find = page.getByRole('dialog').getByRole('combobox');
  await expect(find).toBeVisible();
  await context.setOffline(true);
  for (const name of ['New doc', 'New canvas']) {
    await find.fill(name);
    const option = page.getByRole('option', { name: new RegExp('^' + name) }).first();
    await expect(option).toHaveAttribute('aria-disabled', 'true');
    await expect(option).toContainText("You're offline");
    await find.press('Enter');
    await expect(find).toBeVisible();
  }
  await context.setOffline(false);
  await expect(page.getByRole('option', { name: /^New canvas/ }).first()).not.toHaveAttribute('aria-disabled', 'true');
});

test('each way to add a table row explains when the server is offline', async ({ page, context, app }) => {
  const { workspaceId, projectId } = app.ids;
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId, projectId, name: 'Offline rows',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'date', name: 'Due', type: 'date' },
      { id: 'stage', name: 'Stage', type: 'select' },
    ],
  });
  const path = app.url(`${app.routes.project}/databases/${databaseId}`);
  const check = async (name: RegExp) => {
    const add = page.getByRole('button', { name }).first();
    await expect(add).toBeEnabled();
    await context.setOffline(true);
    await expect(add).toBeDisabled();
    await expect(add).toHaveAccessibleDescription("You're offline");
    await context.setOffline(false);
    await expect(add).toBeEnabled();
  };
  await page.goto(path);
  await check(/^New row$/);
  await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Ready' }] });
  await expect(page.getByText('Ready', { exact: true }).first()).toBeVisible();
  await check(/^New row$/);
  for (const type of ['list', 'board', 'calendar']) {
    await app.rpc('mutation', 'databases:saveView', {
      databaseId, type, name: type, config: type === 'board' ? { groupBy: 'stage' } : {},
    });
    await page.getByRole('tab', { name: type, exact: true }).click();
    await check(type === 'calendar' ? /^New row on / : /^New row$/);
  }
});

test('workspace appearance needs a connection while the device setting works offline', async ({ page, context, app }) => {
  await page.goto(app.url(app.routes.settings + '/look'));
  const shared = page.getByRole('switch', { name: 'Start new people with this look' });
  const local = page.getByRole('switch', { name: 'Use this look on every device' });
  await expect(shared).toBeEnabled();
  await context.setOffline(true);
  await expect(shared).toBeDisabled();
  await expect(shared).toHaveAccessibleDescription("You're offline");
  await expect(local).toBeEnabled();
  await local.click();
  await expect(local).not.toBeChecked();
  await context.setOffline(false);
  await expect(shared).toBeEnabled();
});
