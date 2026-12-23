// One AI, connected once, works in all three of a person's spaces. Its page says where, and each space has a switch and settings
// of its own. One that was connected to a single workspace stays there until its person says otherwise. Run it alone.
import assert from 'node:assert/strict';
import { mcpClient } from './mcp-client.mjs';
import { CLIENT, STUDIO, threeSpaces } from './spaces.mjs';

export default async function spacesAis(ctx) {
  const { page, url, shot, rpc } = ctx;
  const { bea, own, studio, client } = await threeSpaces(ctx);
  const refused = (call) => call.then(() => assert.fail('It was let in'), () => {});
  const connection = async (name) => {
    const { page: rows } = await rpc('query', 'mcpOAuth:list', { paginationOpts: { numItems: 50, cursor: null } });
    return rows.find((g) => g.name === name && !g.revoked);
  };
  const docsIn = async (connectionId, workspaceId) => {
    const { groups } = await rpc('query', 'permissions:get', { connectionId, workspaceId });
    return groups.find((g) => g.group === 'docs').setting;
  };
  const old = await mcpClient(ctx, 'Cursor');

  await page.goto(url(`/w/${own}/agents`));
  await page.getByRole('button', { name: 'Connect another', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('in all your spaces').waitFor();
  const approval = await page.context().newPage();
  await approval.setViewportSize(page.viewportSize());
  const tool = await mcpClient(ctx, 'Claude', approval, undefined, async () => {
    await approval.getByRole('heading', { name: /access to all your spaces/ }).waitFor();
    await approval.getByText(STUDIO).waitFor();
    await shot('spaces-consent', approval);
  });
  await approval.close();
  await dialog.getByRole('button', { name: 'Choose what it can do' }).click();
  const details = page.getByRole('region', { name: 'Connection details' });
  const place = (name) => details.getByRole('button', { name: new RegExp('^' + name) });
  const turn = (name, ai = 'Claude') => details.getByRole('switch', { name: `${ai} in ${name}` });
  await details.getByText('Claude works in all your spaces.').waitFor();
  await details.getByText(/^In Verify, Claude can/).waitFor();
  await shot('spaces-ai');
  for (const space of [STUDIO, CLIENT]) await tool('projects', { space });

  // Off in one space is off there and nowhere else.
  await turn(CLIENT).click();
  await details.getByText(`Claude is switched off in ${CLIENT}.`).waitFor();
  const { id } = await connection('Claude');
  await page.waitForFunction(() => document.querySelectorAll('[role=switch][data-unchecked]').length === 1);
  await settled(async () => (await connection('Claude')).off.length === 1);
  await refused(tool('projects', { space: CLIENT }));
  await tool('projects', { space: STUDIO });
  await shot('spaces-ai-off');
  await turn(CLIENT).click();
  await settled(async () => (await connection('Claude')).off.length === 0);
  await tool('projects', { space: CLIENT });

  // What it may do is set for one space at a time.
  await place(STUDIO).click();
  await details.getByText(new RegExp(`^In ${STUDIO}, Claude can`)).waitFor();
  await details.getByRole('radiogroup', { name: 'Docs', exact: true }).getByRole('radio', { name: 'Off' }).click();
  await page.getByText('Saved', { exact: true }).waitFor();
  assert.deepEqual([await docsIn(id, studio.id), await docsIn(id, own)], ['off', 'allow']);
  await shot('spaces-ai-there');

  // The team keeps members' own AIs out, and a guest of the client is not touched by that.
  await bea.rpc('mutation', 'spaces:setOwnAis', { workspaceId: studio.id, allow: false });
  await details.getByText(/keeps members’ own AIs out\. An owner/).waitFor();
  assert.ok(await turn(STUDIO).isDisabled());
  await shot('spaces-ai-kept-out');
  await refused(tool('projects', { space: STUDIO }));
  await tool('projects', { space: CLIENT });
  await bea.rpc('mutation', 'spaces:setOwnAis', { workspaceId: studio.id, allow: true });
  await turn(STUDIO).and(page.locator('[data-checked]')).waitFor();

  // An older connection: only where it was made, until its person presses the button. It does not sign in again.
  await page.getByRole('group', { name: 'Connected AIs' }).getByRole('button', { name: /^Cursor/ }).click();
  await details.getByText('Only in Verify', { exact: true }).waitFor();
  await shot('spaces-ai-only-here');
  await refused(old('projects', { space: STUDIO }));
  await details.getByRole('button', { name: 'Use it in all my spaces' }).click();
  await shot('spaces-ai-everywhere-ask');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Use it in all my spaces' }).click();
  await details.getByText('Cursor works in all your spaces.').waitFor();
  await old('projects', { space: STUDIO });
  await shot('spaces-ai-everywhere');

  // The one setting a team has for all this.
  await page.goto(url(`/w/${own}/settings/rules`));
  const allowed = page.getByRole('switch', { name: 'Members can use their own AIs here' });
  await allowed.waitFor();
  await shot('spaces-ai-setting');
  await allowed.click();
  await settled(async () => (await rpc('query', 'spaces:list', {})).find((s) => s.id === own).ownAis === false);
  // The owner's own still come in.
  await tool('projects', { space: 'Verify' });
  await rpc('mutation', 'spaces:setOwnAis', { workspaceId: own, allow: true });
  for (const name of ['Claude', 'Cursor']) await rpc('mutation', 'mcpOAuth:revoke', { grantId: (await connection(name)).id });
  await refused(tool('projects', { space: CLIENT }));
  assert.ok(client.id);
}

async function settled(check, tries = 50) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('It did not come to that in time');
}
