import { expect, test } from './app';

test('with no AI yet, Your AIs says how to bring one on the page itself', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Bakery' });
  // As from "Bring your AIs" on Today, which asks for the window that opens once there are others.
  await page.goto(app.url(`/w/${workspaceId}/agents?connect`));
  const ways = page.getByRole('region', { name: 'Connection details' });
  await ways.getByRole('radio', { name: 'Codex' }).click();
  await expect(ways.getByText(/^codex mcp add/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Connect/ })).toHaveCount(0);
});

for (const kind of ['run', 'agent']) {
  test(`an unavailable ${kind} has a way back to Runs`, async ({ page, app }) => {
    await page.goto(app.url(`${app.routes.agents}?${kind}=gone`));
    await expect(page.getByText(`This ${kind} is unavailable`)).toBeVisible();
    await page.getByRole('button', { name: 'Back to Runs' }).click();
    await expect(page).toHaveURL(app.url(app.routes.agents + '?runs'));
    await expect(page.getByRole('heading', { name: 'Runs', exact: true })).toBeVisible();
  });
}

test('a missing connection does not show another connection in its place', async ({ page, app }) => {
  await page.goto(app.url(app.routes.agents + '?connection=gone'));
  await expect(page.getByText('This connection is unavailable')).toBeVisible();
  await page.getByRole('button', { name: 'Back to Your AIs' }).click();
  await expect(page).toHaveURL(app.url(app.routes.agents));
  await expect(page.getByText('This connection is unavailable')).toBeHidden();
});
