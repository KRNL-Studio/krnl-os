// Start with up --support. The Cloud roster and space list use stand-ins. Consent is kept by the test core.
import assert from 'node:assert/strict';

export default async function supportAccess({ page, url, state, settle, shot, rpc }) {
  const { workspaceId, projectId } = state.ids;
  await page.route('**/api/spaces', route => route.fulfill({ json: { spaces: [] } }));
  const status = () => rpc('query', 'support:status', { workspaceId });
  await page.route('**/api/cloud/people*', route => route.fulfill({ json: {
    people: [], used: 1, seats: 1, owner: true, ownerEmail: null,
    guests: { limit: 5, used: 0, left: 5 }, levels: ['view', 'comment', 'edit'],
  } }));
  const button = (root, name) => root.getByRole('button', { name, exact: true });
  const allow = button(page, 'Allow a visit');
  const stop = button(page, 'Stop now');
  assert.equal((await status()).permission, null);
  await page.goto(url(state.routes.settings + '/people'));
  await allow.waitFor();
  await allow.scrollIntoViewIfNeeded();
  await settle();
  await shot('support-off');

  // How the inbox tells of visits: by the day at first, and as chosen after a reload.
  const notices = page.locator('#machine-notices');
  assert.equal((await status()).notices, 'daily');
  assert.match(await notices.innerText(), /Once a day/);
  await notices.click();
  await settle();
  await shot('support-notices');
  await page.getByRole('option', { name: 'Never' }).click();
  await page.waitForFunction(() => /Never/.test(document.querySelector('#machine-notices')?.innerText ?? ''));
  await page.reload();
  await notices.waitFor();
  assert.match(await notices.innerText(), /Never/);
  assert.equal((await status()).notices, 'off');
  await notices.scrollIntoViewIfNeeded();
  await allow.click();
  const dialog = page.getByRole('dialog', { name: 'Allow a visit' });
  const confirm = button(dialog, 'Allow a visit');
  await dialog.getByText('1 day', { exact: true }).waitFor();
  await dialog.getByText('Look only', { exact: true }).waitFor();
  assert.ok(await confirm.isDisabled());
  const choices = dialog.getByRole('checkbox');
  assert.equal(await dialog.getByRole('checkbox', { checked: true }).count(), 0);
  const workspace = await rpc('query', 'workspaces:get', { workspaceId });
  const project = workspace.projects.find(row => row.project._id === projectId).project;
  await choices.nth(1).waitFor();
  await dialog.getByText(project.name, { exact: true }).click();
  await settle();
  await shot('support-choose');
  await confirm.click();
  await stop.waitFor();
  const { permission, now } = await status();
  assert.deepEqual(permission.projects, [projectId]);
  assert.equal(permission.edit, false);
  assert.ok(permission.until > now + 86300000 && permission.until <= now + 86400000);
  await page.reload();
  await stop.waitFor();
  await stop.scrollIntoViewIfNeeded();
  await settle();
  await shot('support-on');
  await stop.click();
  await allow.waitFor();
  assert.equal((await status()).permission, null);

  // A local test core never issues visit links. Exercise the browser with a stand-in.
  let title = 'Review the launch plan';
  await page.route('**/api/support', async route => {
    const request = route.request().postDataJSON();
    if (request.action === 'change') title = request.title;
    const reply = {
      open: { session: 'fixture' },
      workspace: {
        visitor: 'KRNL Studio support', name: 'Verify', until: permission.until, edit: true,
        projects: [{ id: projectId, name: project.name }],
      },
      project: [{ kind: 'issue', id: 'fixture', title }],
      read: { title, body: 'Check the dates.' },
      change: null,
    };
    return route.fulfill({ json: reply[request.action] });
  });
  await page.goto(url('/support#fixture'));
  await button(page, project.name).click();
  assert.equal(new URL(page.url()).hash, '');
  await page.getByRole('button', { name: /Review the launch plan/ }).click();
  await page.getByLabel('Title', { exact: true }).fill('Check the launch plan');
  await settle();
  await shot('support-visit');
  await button(page, 'Save changes').click();
  await page.getByRole('button', { name: /Check the launch plan/ }).waitFor();
  assert.equal(title, 'Check the launch plan');
  await button(page, 'Close visit').click();
  await page.getByText(/This visit has ended/).waitFor();
}
