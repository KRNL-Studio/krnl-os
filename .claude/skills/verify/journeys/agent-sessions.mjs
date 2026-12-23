import assert from 'node:assert/strict';

/* Two Claude Code sessions on one device show apart under their device agent (KOB-13). A throwaway device key calls
   the real local /api/agent twice, as one agent from two sessions, the way the MCP server does. The Agents page lists
   both under the agent, by handle and folder name, and the API agrees. The key is revoked at the end. Run it with
   and without --phone. */

const A = '7f3a91c2-0d4e-4b6a-9c1f-2e5d8a7b6c40';
const B = '9b2c0b11-9e2d-4c3f-8a5b-1d6e7f8a9b20';

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const workspaceId = state.ids.workspaceId;
  const { id: keyId, key } = await rpc('mutation', 'keys:create', { workspaceId, label: 'Verify sessions' });
  // A name is an agent on one key for good, so each run has its own.
  const agent = `claude-code@verify-${Date.now().toString(36)}`;
  try {
    const call = async (session) => {
      const r = await fetch(url('/api/agent'), {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ agent, action: 'checkin', args: {}, session }),
      });
      assert.equal(r.status, 200, await r.text());
    };
    await call({ cli: 'claude', id: A, cwd: 'krnl-os' });
    await call({ cli: 'claude', id: B, cwd: 'what-changed' });

    const members = await rpc('query', 'members:list', { workspaceId });
    const agentId = members.find((m) => m.member.name === agent).member._id;
    const listed = (await rpc('query', 'liveSessions:mine', { workspaceId })).filter((s) => s.agentId === agentId);
    assert.deepEqual(listed.map((s) => `${s.handle} ${s.cwd}`).sort(), ['7f3a krnl-os', '9b2c what-changed']);

    await page.goto(url(state.routes.agents + '?runs'));
    await settle();
    const list = page.getByRole('grid', { name: 'Your sessions' });
    await list.waitFor();
    // A person reads the tool's name, not how it signs its work.
    const rows = await list.getByRole('row').filter({ hasText: 'Claude Code' }).filter({ hasText: /#7f3a|#9b2c/ }).allInnerTexts();
    assert.equal(rows.length, 2, JSON.stringify(rows));
    assert.ok(rows.some((r) => r.includes('#7f3a') && r.includes('krnl-os') && r.includes('Active')), JSON.stringify(rows));
    assert.ok(rows.some((r) => r.includes('#9b2c') && r.includes('what-changed')), JSON.stringify(rows));
    // The list stays inside the page at phone width.
    const box = await list.boundingBox();
    assert.ok(box && box.x + box.width <= page.viewportSize().width, `the sessions overflow: ${JSON.stringify(box)}`);
    await list.scrollIntoViewIfNeeded();
    await shot(page.viewportSize().width < 500 ? 'agent-sessions-phone' : 'agent-sessions');
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId });
  }
};
