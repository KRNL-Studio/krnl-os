import { expect, settle, shot, test } from './app';

test('a session a device sends shows in History and opens to its conversation', async ({ page, app }, testInfo) => {
  // A disposable device key, revoked below, sends one Claude Code session as the history CLI would.
  const device = await app.rpc('mutation', 'keys:create', {
    workspaceId: app.ids.workspaceId,
    label: `Screens ${app.stamp}`,
  });
  const title = `Fix the invoice export (${app.stamp})`;
  const at = Date.UTC(2026, 11, 1, 9);
  try {
    const res = await fetch(app.url('/api/history'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${device.key}`, 'connection': 'close' },
      body: JSON.stringify({
        sessions: [
          {
            source: 'claude',
            id: `screens-${app.stamp}`,
            title,
            cwd: '/home/dev/billing',
            startedAt: at,
            from: 0,
            messages: [
              { role: 'user', text: 'The invoice export drops the tax line', at },
              { role: 'assistant', text: 'The rounding happens before the tax is added.', at: at + 60_000 },
            ],
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
  } finally {
    await app.rpc('mutation', 'keys:revoke', { keyId: device.id });
  }

  await page.goto(app.url(app.routes.history));
  await page.getByRole('button', { name: 'Sessions and import' }).click();
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Sessions' })).toBeVisible();
  await page.getByRole('grid', { name: 'Sessions' }).getByRole('link', { name: title }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await expect(page.getByText('The invoice export drops the tax line')).toBeVisible();
  await shot(page, testInfo, 'history');
});
