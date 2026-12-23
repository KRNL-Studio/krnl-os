import assert from 'node:assert/strict';
import { mcpClient } from './mcp-client.mjs';

// Register a disposable app against the loopback core. Only the real owner should see these switches.
export default async function verify({ state, rpc, page, url, shot }) {
  const workspaceId = state.ids.workspaceId;
  const name = 'Review assistant';
  await page.addInitScript(() => {
    window.movedActions = false;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput && entry.sources.some(({ node }) => node?.querySelector?.('.choice-action'))) {
          window.movedActions = true;
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await page.goto(url(state.routes.agents));
  // With no AI yet the ways in are on the page. Later they open in a window over it.
  const none = page.getByText('No AIs connected yet. Which do you use?');
  const another = page.getByRole('button', { name: 'Connect another', exact: true });
  await none.or(another).waitFor();
  const first = await none.isVisible();
  if (!first) await another.click();
  const ways = first ? page.getByRole('region', { name: 'Connection details' }) : page.getByRole('dialog');
  await ways.getByRole('radiogroup', { name: 'MCP client' }).waitFor();
  await shot('connect-ai');
  assert.equal(await page.evaluate(() => window.movedActions), false, 'The Connect action moved after loading');
  // Consent through a second client while they stay open. The subscription must notice it.
  const approval = await page.context().newPage();
  try {
    await mcpClient({ url, rpc, state }, name, approval, async () => {
      // Agreed to and not yet signed in: the server knows it, and the page does not call it connected.
      const { page: waiting } = await rpc('query', 'mcpOAuth:list', { paginationOpts: { numItems: 50, cursor: null } });
      assert.equal(waiting.find((g) => g.name === name && !g.revoked)?.connected, false);
      assert.equal(await ways.getByRole('radiogroup', { name: 'MCP client' }).isVisible(), true);
    });
  } finally {
    await approval.close();
  }
  const { page: grants } = await rpc('query', 'mcpOAuth:list', { paginationOpts: { numItems: 50, cursor: null } });
  const grant = grants.find((g) => g.everywhere && g.name === name && !g.revoked);
  assert.ok(grant);
  try {
    if (!first) {
      await ways.getByText(name + ' is connected.', { exact: true }).waitFor();
      await shot('connected');
      await ways.getByRole('button', { name: 'Choose what it can do' }).click();
    }
    await page.getByRole('button', { name: new RegExp(name) }).and(page.locator('[aria-current]')).waitFor();
    await page.getByRole('button', { name: 'Connect another', exact: true }).waitFor();
    const group = page.getByRole('radiogroup', { name: 'Docs', exact: true });
    await group.getByRole('radio', { name: 'Allow' }).focus();
    await page.keyboard.press('ArrowRight');
    await page.getByText('Saved', { exact: true }).waitFor();
    const result = await rpc('query', 'permissions:get', { connectionId: grant.id, workspaceId });
    assert.equal(result.groups.find((g) => g.group === 'docs').setting, 'ask');
    await page.reload();
    await group.getByRole('radio', { name: 'Ask me first', exact: true, checked: true }).waitFor();
    await shot('permissions');
    assert.equal(await page.evaluate(() => window.movedActions), false, 'The Connect action moved after a reload');
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Disconnect' }).click();
    await page.getByRole('button', { name: new RegExp(name) }).waitFor({ state: 'hidden' });
  } finally {
    const { page: rows } = await rpc('query', 'mcpOAuth:list', { paginationOpts: { numItems: 50, cursor: null } });
    if (rows.some((g) => g.id === grant.id && !g.revoked)) await rpc('mutation', 'mcpOAuth:revoke', { grantId: grant.id });
  }
}
