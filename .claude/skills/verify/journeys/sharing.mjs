import assert from 'node:assert/strict';

/* One project shared with one person, at View, then Edit, then not at all. The owner opens Share on "Launch", types
   Bea's address and sends her the link. She opens it in a browser of her own, says what to call her, and lands in
   that project and nothing else: not the other project, by its name, its address or a search. At View she can read
   the chat but not post. The owner makes it Edit in the same window, and her open page lets her post without a
   reload. The owner stops sharing, told first what she loses, and her open page lets go of the project by itself.
   The other screens agree: Bea's access is named by its level, and members may share only once the switch is on.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/sharing.mjs
   (and --phone). */

export default async ({ page: owner, url, state, settle, shot, rpc, person }) => {
  const { workspaceId, projectId, channelId } = state.ids;
  const run = Date.now().toString(36);
  const phone = owner.viewportSize().width < 768;
  const secret = `Payroll ${run}`;
  const hidden = await rpc('mutation', 'projects:create', { workspaceId, name: secret });
  await rpc('mutation', 'issues:create', { projectId: hidden, title: `Raise for Sam ${run}` });
  const shared = async () => rpc('query', 'sharing:project', { projectId });

  /* ---- who may share */
  await owner.goto(url(`/w/${workspaceId}/settings/members`));
  await settle();
  const members = owner.getByRole('switch', { name: 'Members can share projects' });
  assert.equal(await members.isChecked(), false);
  const may = async () => (await rpc('query', 'workspaces:get', { workspaceId })).workspace.membersCanShare === true;
  for (const on of [true, false]) {
    await members.click();
    await owner.getByRole('switch', { name: 'Members can share projects', checked: on }).waitFor();
    assert.equal(await may(), on);
    if (on) await shot('sharing-setting');
  }

  /* ---- the owner shares it, at View unless told otherwise, and asking twice gives the same code */
  const name = `bea${run.replace(/[^a-z]/g, '')}`.slice(0, 20);
  const email = `${name}@atlas.test`;
  const called = `Bea ${run}`;
  const window = owner.getByRole('dialog', { name: 'Share Launch' });
  const openShare = async () => {
    await owner.goto(url(state.routes.project));
    await settle();
    if (phone) {
      await owner.getByRole('navigation', { name: 'Launch pages' }).getByRole('button', { name: 'More', exact: true }).click();
      await owner.getByRole('menuitem', { name: /^Share/ }).click();
    } else await owner.getByRole('button', { name: /^Share/ }).click();
    await window.waitFor();
  };
  await openShare();
  assert.match(await window.getByRole('combobox', { name: 'What they can do' }).innerText(), /Can view/);
  const field = window.getByRole('textbox', { name: 'Name or email' });
  await field.fill('nobody');
  await field.press('Enter');
  await window.getByRole('alert').waitFor();
  await field.fill(email);
  await field.press('Enter');
  await window.getByText(`Send ${email} this link.`).waitFor();
  await window.getByRole('listitem').filter({ hasText: email }).getByText(/^Invited\. Can view/).waitFor();
  await shot('sharing-invite');
  const made = (await shared()).invitations.find((i) => i.email === email);
  assert.equal(made.level, 'view');
  assert.equal((await rpc('mutation', 'sharing:share', { projectId, email })).code, made.code);
  assert.deepEqual((await shared()).levels, ['view', 'comment', 'edit']);

  /* ---- Bea opens the link and is in the project, and only that project */
  const bea = await person(name);
  const { page } = bea;
  // A phone may open on the list of channels, and then the channel is one touch further.
  const openChannel = async () => {
    const readOnly = page.getByPlaceholder('You can read this channel but not post in it');
    const row = page.getByRole('region', { name: 'Chat index' }).getByText('launch', { exact: true });
    await page.goto(url(state.routes.chat));
    await readOnly.or(row).first().waitFor();
    if (!(await readOnly.isVisible())) await row.click();
    await readOnly.waitFor();
  };
  await page.goto(url(made.path));
  const asked = page.getByRole('textbox', { name: 'What should we call you?' });
  await asked.fill(called);
  await asked.press('Enter');
  await page.getByRole('heading', { name: 'Bring your AIs' }).waitFor();
  await page.getByText('2 of 2').waitFor();
  await page.getByRole('button', { name: 'Do this later' }).click();
  await page.waitForURL(url(state.routes.project));
  await openChannel();
  assert.equal(await page.getByText(secret).count(), 0, 'the other project shows');
  await bea.shot('sharing-view');
  await page.goto(url(`/w/${workspaceId}/p/${hidden}/issues`));
  await page.getByText('This project does not exist, or it is not shared with you').waitFor();
  assert.ok(!/Payroll|Raise for Sam/.test(await page.locator('body').innerText()), 'the other project opened by its address');
  await bea.shot('sharing-other-project');
  const found = await bea.rpc('query', 'search:all', { workspaceId, q: run });
  assert.ok(!JSON.stringify(found).includes('Raise for Sam'), 'a search found the other project');
  await assert.rejects(bea.rpc('mutation', 'sharing:share', { projectId, email: 'someone@atlas.test' }));

  /* ---- Edit reaches her open page without a reload */
  await openChannel();
  const { memberId } = (await shared()).people.find((p) => p.name === called);
  await window.getByRole('button', { name: `${called}: Can view` }).click();
  await owner.getByRole('menuitemradio', { name: 'Can edit' }).click();
  const box = page.getByRole('textbox', { name: 'Message #launch' });
  await box.fill(`Hello from ${run}`);
  await box.press('Enter');
  await page.getByText(`Hello from ${run}`).first().waitFor();
  await bea.shot('sharing-edit');
  await owner.goto(url(`/w/${workspaceId}/settings/members`));
  await owner.getByRole('button', { name: `Actions for ${called}` }).click();
  await owner.getByRole('menuitem', { name: 'Edit access' }).click();
  const hers = owner.getByRole('dialog');
  await hers.getByText('Everything except starting AI runs').waitFor();
  assert.match(await hers.getByRole('combobox', { name: 'Access in' }).innerText(), /Launch/);
  await shot('sharing-access');
  await owner.keyboard.press('Escape');
  const feed = await rpc('query', 'messages:list', { channelId, paginationOpts: { numItems: 10, cursor: null } });
  assert.ok(feed.page.some((m) => m.message.body === `Hello from ${run}`), 'her message was not saved');

  /* ---- stopping empties her open page, and the workspace is no longer hers */
  await openShare();
  await window.getByRole('button', { name: `${called}: Can edit` }).click();
  await owner.getByRole('menuitem', { name: 'Stop sharing' }).click();
  const ask = owner.getByRole('alertdialog', { name: `Stop sharing with ${called}?` });
  await ask.getByText('They lose this project now.').waitFor();
  await shot('sharing-stop');
  await ask.getByRole('button', { name: 'Stop sharing' }).click();
  await page.getByText(`Hello from ${run}`).first().waitFor({ state: 'hidden' });
  await page.getByRole('heading').first().waitFor();
  await page.getByText('You no longer have access to Verify').waitFor();
  await bea.shot('sharing-stopped');
  assert.deepEqual(await bea.rpc('query', 'workspaces:mine', {}), []);
  await assert.rejects(bea.rpc('mutation', 'messages:send', { channelId, body: 'still here?' }));
  assert.ok(!(await shared()).people.some((p) => p.memberId === memberId));
};
