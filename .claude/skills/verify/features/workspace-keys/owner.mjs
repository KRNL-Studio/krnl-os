// KOB-144: an owner makes a workspace API key in Settings and sees it once. Over /api/agent the key is its agent,
// reads only its project and has its writes refused. People says the key decides, and revoking stops it.
export default async ({ page, url, state, settle, shot, rpc }) => {
  const name = `release-bot-${Date.now().toString(36)}`;
  const settings = (tab) => url(`${state.routes.settings}/${tab}`);
  let key = '';
  const agent = async (action, args = {}) => {
    const r = await page.request.post(url('/api/agent'), { headers: { authorization: `Bearer ${key}` }, data: { agent: 'whatever@verify', action, args } });
    return { status: r.status(), ...(await r.json()) };
  };

  // There must be a project outside the scope for the list check to prove anything.
  await rpc('mutation', 'projects:create', { workspaceId: state.ids.workspaceId, name: 'Outside ' + name });
  await page.goto(settings('agents'));
  await settle();
  await page.getByRole('button', { name: 'New key' }).click();
  const form = page.getByRole('dialog', { name: 'New workspace API key' });
  await form.getByLabel('Agent name').fill(name);
  await form.getByRole('checkbox', { name: 'Launch' }).click();
  await form.getByRole('radio', { name: 'Read only' }).click();
  await form.getByLabel('Ends after').click();
  await page.getByRole('option', { name: '7 days' }).click();
  await shot('workspace-key-form');
  await form.getByRole('button', { name: 'Make key' }).click();

  const shown = page.getByRole('textbox', { name: 'The new key' });
  await shown.waitFor();
  key = await shown.inputValue();
  if (!/^atlas_[A-Za-z0-9_-]{40,}$/.test(key)) throw new Error('No key was shown');
  // Never put even a test key in a screenshot.
  await page.getByRole('button', { name: 'Done' }).click();
  const row = page.getByRole('row').filter({ hasText: name });
  await row.getByText('Read only in Launch').waitFor();
  await row.getByText(/^Ends \d{1,2} \w+ \d{4}$/).waitFor();
  const keys = await rpc('query', 'keys:workspaceKeys', { workspaceId: state.ids.workspaceId });
  const created = keys.find((k) => k.name === name);
  if (!created || created.lastUsedAt != null) throw new Error('Expected an unused workspace key');
  if ((await page.content()).includes(key)) throw new Error('The key is still on the page after Done');
  await shot('workspace-key-listed');

  // Over the agent API it is its agent, whatever name it gives, in Launch only, and read only.
  const hello = await agent('checkin');
  if (hello.result?.you !== name) throw new Error(`checkin: ${JSON.stringify(hello)}`);
  const projects = await agent('projects');
  if (JSON.stringify(projects.result?.map((p) => p.name)) !== '["Launch"]') throw new Error(`projects: ${JSON.stringify(projects)}`);
  if (!(await agent('issues', { project: 'Launch' })).result?.issues?.length) throw new Error('issues: Launch read nothing');
  const write = await agent('issue_add', { project: 'Launch', title: 'Not allowed' });
  if (write.status !== 403 || !/level: this workspace API key is read-only/.test(write.error?.message)) throw new Error(`issue_add: ${JSON.stringify(write)}`);

  // People shows what the key decides, not a grant editor.
  await page.goto(settings('members'));
  await settle();
  await row.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Edit access' }).click();
  const access = page.getByRole('dialog', { name });
  await access.getByText(/Its workspace API key decides what it reaches: read only in Launch, until/).waitFor();
  if (await access.getByLabel('Access in').count()) throw new Error('A grant editor is shown for an agent on a workspace key');
  await settle();
  await shot('workspace-key-member');
  await access.getByRole('button', { name: 'Close' }).first().click();

  // Revoking stops it at once.
  await page.goto(settings('agents'));
  await settle();
  await row.getByRole('button', { name: `Actions for ${name}` }).click();
  await page.getByRole('menuitem', { name: 'Revoke' }).click();
  // It cannot be undone, so the row asks first, as the bulk Revoke does.
  await page.getByRole('alertdialog', { name: `Revoke ${name}?` }).getByRole('button', { name: 'Revoke' }).click();
  await row.getByText('Revoked').waitFor();
  const after = await agent('issues', { project: 'Launch' });
  if (after.status !== 401) throw new Error(`After revoking: ${JSON.stringify(after)}`);
  await shot('workspace-key-revoked');
};
