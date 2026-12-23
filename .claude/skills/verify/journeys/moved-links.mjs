import assert from 'node:assert/strict';

/* A workspace that moved to KRNL Cloud keeps its id, and its pages, messages and issues keep links that name the
   old address. Each opens the same page here, and the browser never asks the old address for anything.
   Run it with and without --phone. */

const OLD = 'https://old.example.test';

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const { workspaceId, projectId, channelId } = state.ids;
  const target = state.routes.doc;
  const there = OLD + target;
  const context = page.context();
  const outside = [];
  await context.route(`${OLD}/**`, (route) => {
    outside.push(route.request().url());
    return route.abort();
  });

  const stamp = Date.now().toString(36);
  const text = `The plan is [here](${there}).`;
  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: `Moved links ${stamp}` });
  try {
    const title = `Moved ${stamp}`;
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential.key}` },
      body: JSON.stringify({ agent: `mover${stamp}@verify`, action: 'doc_write', args: { project: 'Launch', title, markdown: text, create: true } }),
    });
    const wrote = await response.json();
    assert.ok(response.ok && !wrote.error, `doc_write: ${JSON.stringify(wrote.error ?? response.status)}`);
    await rpc('mutation', 'messages:send', { channelId, body: text });
    const issue = await rpc('mutation', 'issues:create', { projectId, title, description: text });

    /** Click the link as it was written. It may open here or, where links open a tab, in a new one. */
    const follow = async (place) => {
      const link = page.getByRole('link', { name: 'here', exact: true }).last();
      await link.waitFor();
      assert.equal(await link.getAttribute('href'), there, `${place}: the link was rewritten`);
      await shot(`old-link-in-${place}`);
      const from = page.url();
      const popup = context.waitForEvent('page', { timeout: 10_000 }).catch(() => null);
      const here = page.waitForURL((u) => u.href !== from, { timeout: 10_000, waitUntil: 'commit' }).then(() => page, () => null);
      await link.click();
      const landed = await Promise.race([popup.then((p) => p ?? here), here.then((p) => p ?? popup)]);
      assert.ok(landed, `${place}: nothing opened`);
      await landed.waitForURL((u) => u.origin === new URL(state.url).origin && u.pathname === target);
      await landed.getByText('Launch plan').first().waitFor();
      if (landed !== page) await landed.close();
    };

    await page.goto(url(state.routes.chat));
    await settle();
    await follow('chat');

    await page.goto(url(`${state.routes.issues}/${issue.id}`));
    await settle();
    await follow('an-issue');

    // The page itself is opened from the library, as a person would.
    await page.goto(url(state.routes.knowledge));
    await settle();
    await page.getByRole('main').getByRole('link', { name: new RegExp(title) }).first().click();
    await page.waitForURL((u) => u.pathname.includes('/docs/') && u.pathname !== target);
    await settle();
    await follow('a-page');

    assert.deepEqual(outside, [], 'the browser went to the old address');
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
  }
};
