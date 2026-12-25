import assert from 'node:assert/strict';
import { issuesOf } from './issues-list.mjs';

/** Real UI and API on the disposable core. No CLI or model process is ever started. */
export default async (ctx) => {
  const { page, url, state, settle, shot, rpc } = ctx;
  const { sheet, open, at, row: rowOf } = issuesOf(ctx);
  assert.equal(state.preview, false, 'dogfood needs the real local API');
  assert.equal(state.core, true);
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(state.url).hostname));
  assert.equal((await rpc('query', 'users:me')).name, 'Verify Owner');
  const { workspaceId, projectId } = state.ids;
  const stamp = Date.now().toString(36);
  const title = `Dogfood issue ${stamp}`;
  const name = `Dogfood Scout ${stamp}`;
  const host = `dogfood@verify-${stamp}`;
  const device = `verify-${stamp}`;
  const isPhone = page.viewportSize().width < 768;
  const modifier = await page.evaluate(() => /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent)) ? 'Meta' : 'Control';
  const modifierFlag = modifier === 'Meta' ? { metaKey: true } : { ctrlKey: true };
  const checkFit = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'page overflows the viewport');

  // The page shows a change before it is saved. Make one, and wait for the core's answer to `path`.
  const saved = async (path, change) => {
    const calls = (response) => (response.url() === url('/api/rpc') && response.request().postDataJSON()?.calls) || [];
    const answered = page.waitForResponse((response) => calls(response).some((call) => call.path === path));
    await change();
    const response = await answered;
    const result = (await response.json()).results[calls(response).findIndex((call) => call.path === path)];
    assert.equal(result.status, 'success', `${path} failed: ${result.errorMessage}`);
    return result.value;
  };

  await page.goto(url(state.routes.issues));
  await settle();
  await page.getByRole('main').getByRole('button', { name: 'New issue', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByPlaceholder('Issue title').fill(title);
  await dialog.getByPlaceholder('Add description…').fill('Synthetic local verification. No customer data.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).focus();
  // A shortcut of the shell does nothing behind a dialog.
  const layout = () => page.locator('html').getAttribute('data-layout');
  const before = await layout();
  await page.keyboard.press(`${modifier}+\\`);
  assert.equal(await layout(), before, 'sidebar changed behind a dialog');
  await page.keyboard.press(`${modifier}+k`);
  assert.equal(await page.getByRole('dialog').count(), 1, 'the palette stacked on a dialog');
  await checkFit();
  await shot('dogfood-shortcut-dialog');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await dialog.waitFor({ state: 'hidden' });

  // IME and consumed events cannot be produced by keyboard.press. Dispatch the native event shapes.
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await page.locator('body').dispatchEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...modifierFlag, ...extra });
    assert.equal(await page.getByRole('dialog').count(), 0, 'a composing or held key opened the palette');
  }
  await page.evaluate((flags) => {
    document.body.addEventListener('keydown', (event) => event.preventDefault(), { once: true });
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true, ...flags }));
  }, modifierFlag);
  assert.equal(await page.getByRole('dialog').count(), 0, 'a consumed key opened the palette twice');
  await page.keyboard.press(`${modifier}+k`);
  await page.getByRole('dialog', { name: 'Find or do anything' }).waitFor();
  await page.keyboard.press(`${modifier}+k`);
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  await page.getByRole('main').getByRole('button', { name: 'New issue', exact: true }).click();
  await dialog.getByPlaceholder('Issue title').fill(title);
  await saved('issues:create', () => dialog.getByRole('button', { name: /Create issue/ }).click());
  await dialog.waitFor({ state: 'hidden' });
  const list = await rpc('query', 'issues:list', { projectId });
  const created = list.rows.find((row) => row.issue.title === title);
  assert.ok(created, 'created issue is missing from persistence');
  if (isPhone) {
    await open(title);
    await sheet.getByRole('button', { name: 'Status: To do. Change status' }).tap();
    await saved('issues:update', () => page.getByRole('menuitem', { name: /^In progress/ }).tap());
    await sheet.getByRole('button', { name: 'Status: In progress. Change status' }).waitFor();
    await settle();
    assert.equal((await rpc('query', 'issues:get', { issueId: created.issue._id })).issue.status, 'in_progress');
    await page.goto(url(state.routes.issues));
    await page.reload();
    await settle();
    // The list groups by status, so the issue now sits under In progress.
    await page.getByRole('region', { name: 'In progress' }).getByRole('link', { name: title }).waitFor();
  } else {
    const row = await at(title);
    assert.ok((await row.innerText()).includes(created.key));
    await row.getByRole('button', { name: 'Status: To do. Change status' }).click();
    await saved('issues:update', () => page.getByRole('menuitem', { name: /^In progress/ }).click());
    await row.getByRole('button', { name: 'Status: In progress. Change status' }).waitFor();
    await settle();
    assert.equal((await rpc('query', 'issues:get', { issueId: created.issue._id })).issue.status, 'in_progress');
    await page.reload();
    await settle();
    await page.getByRole('region', { name: 'In progress' }).getByRole('link', { name: title }).waitFor();
    assert.equal(await rowOf(title).count(), 1);
  }
  await checkFit();
  await shot('dogfood-issue-saved');

  // A disposable device speaks only to this local API. Its key stays in memory and is revoked below.
  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: `Dogfood ${stamp}` });
  const agent = async (action, args = {}) => {
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential.key}` },
      body: JSON.stringify({ agent: host, action, args }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, `${action} failed: ${body.error?.message ?? response.status}`);
    return body.result;
  };
  // What today's runner sends: a poll without `authorize` is told to update and is offered nothing.
  const poll = () => agent('runner_poll', { device, agents: [host], sealed: true, levels: true, authorize: true, platform: 'linux', kit: 'verify-dogfood' });
  try {
    await poll();
    await page.goto(url(state.routes.agents + '?runs'));
    await settle();
    await page.getByRole('button', { name: 'New agent', exact: true }).click();
    const agentDialog = page.getByRole('dialog', { name: 'New agent' });
    await agentDialog.getByRole('combobox', { name: 'Runs on' }).click();
    await page.getByRole('option', { name: host, exact: true }).click();
    await agentDialog.getByLabel('Name', { exact: true }).fill(name);
    await agentDialog.getByLabel('Standing instructions (optional)', { exact: true }).fill('Synthetic fixture only. Never launch a real process.');
    await agentDialog.getByRole('button', { name: 'Create agent', exact: true }).click();
    await agentDialog.waitFor({ state: 'hidden' });
    const members = await rpc('query', 'members:list', { workspaceId });
    const named = members.find((member) => member.member.name === name);
    assert.ok(named?.member.agent?.hostId, 'named agent was not saved with its device host');
    assert.equal(named.member.agent.hostId, members.find(({ member }) => member.name === host)?.member._id);
    await poll();
    await page.goto(url(`${state.routes.issues}/${created.issue._id}`));
    await settle();
    await sheet.getByRole('button', { name: 'More actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Assign agent', exact: true }).click();
    const runDialog = page.getByRole('dialog', { name: 'Start a run', exact: true });
    await runDialog.getByRole('combobox', { name: 'Agent', exact: true }).click();
    await page.getByRole('option', { name: new RegExp(`^${name}( \\(|$)`) }).click();
    const prompt = `Read ${created.key}. Synthetic dogfood ${stamp}.`;
    await runDialog.getByLabel('What should it do?', { exact: true }).fill(prompt);
    await runDialog.getByRole('button', { name: 'Start', exact: true }).click();
    await runDialog.waitFor({ state: 'hidden' });
    const runs = await rpc('query', 'runs:list', { workspaceId });
    const run = runs.find((row) => row.run.agentId === named.member._id && row.run.prompt.includes(prompt));
    assert.equal(run?.run.status, 'queued', 'UI start did not persist exactly one queued run');
    assert.equal(run.run.issueId, created.issue._id, 'the run lost its issue context');
    assert.equal(run.run.projectId, projectId, 'the run lost its project context');
    assert.equal(runs.filter((row) => row.run.prompt.includes(prompt)).length, 1);
    assert.ok((await poll()).runs.some((item) => item.id === run.run._id), 'runner cannot see the queued run');
    const nonce = `dogfood-${stamp}`;
    const claim = await agent('run_claim', { id: run.run._id, device, runner: 'synthetic-dogfood', hold: true, levels: true, nonce, authorize: true });
    assert.equal(claim.won, true);
    assert.equal((await agent('run_claim', { id: run.run._id, device, runner: 'second-synthetic-runner', hold: true, levels: true, nonce: `${nonce}-second`, authorize: true })).won, false, 'a second runner claimed the same run');
    // The runner asks leave to start before it launches anything, and reports under the claim's nonce.
    assert.equal((await agent('run_update', { id: run.run._id, nonce, launch: true })).launched, true, 'the claimed run was not let start');
    // Longer than the list sends, so its first line is only in the details.
    const output = ['Synthetic dogfood started.', ...Array.from({ length: 40 }, (_, i) => `Synthetic step ${i + 1}.`), 'Synthetic dogfood completed without launching a process.'].join('\n');
    await agent('run_update', { id: run.run._id, nonce, status: 'done', exit: 0, tail: output, ...(claim.release ? { release: claim.release } : {}) });
    const completed = (await rpc('query', 'runs:list', { workspaceId })).find((row) => row.run._id === run.run._id);
    assert.equal(completed.run.status, 'done');
    assert.equal(completed.run.exit, 0);
    assert.ok(completed.run.endedAt);
    assert.equal(completed.run.tailCut, true);
    assert.ok(!completed.run.tail.includes('Synthetic dogfood started.'));
    assert.deepEqual(await rpc('query', 'runs:output', { runId: run.run._id }), { tail: output });
    await page.goto(url(state.routes.agents + '?runs'));
    await settle();
    const runRegion = page.getByRole('region', { name: 'Recent', exact: true }).getByRole('row').filter({ hasText: prompt });
    await runRegion.getByText(prompt, { exact: false }).waitFor();
    await runRegion.getByRole('img', { name: 'Done', exact: true }).waitFor();
    if (!isPhone) {
      await runRegion.getByText(prompt, { exact: false }).click();
      const details = page.getByRole('dialog', { name });
      await details.getByText(output, { exact: true }).waitFor();
      await page.keyboard.press('Escape');
    }
    await checkFit();
    await shot('dogfood-agent-run-saved');
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
  }

  await page.goto(url(state.routes.chat));
  await settle();
  const message = `Dogfood ${stamp}: ${created.key} verified through UI and persistence.`;
  const box = page.getByRole('textbox', { name: 'Message #launch' });
  await box.fill(message);
  const sent = await saved('messages:deliver', () => box.press('Enter'));
  await page.getByText(message, { exact: true }).first().waitFor();
  assert.ok(sent.id, 'chat send returned no saved message ID');
  await page.reload();
  await settle();
  await page.getByText(message, { exact: true }).first().waitFor();
  const feed = await rpc('query', 'messages:list', { channelId: state.ids.channelId, paginationOpts: { numItems: 30, cursor: null } });
  assert.ok(feed.page.some((item) => item.message._id === sent.id && item.message.body === message),
    `chat result was not persisted: ${JSON.stringify({ savedId: sent.id, expected: message, rows: feed.page.map((item) => ({ id: item.message._id, body: item.message.body })) })}`);

  await page.goto(url(`${state.routes.project}/changelog`));
  await settle();
  await page.getByRole('button', { name: 'Set up changelog' }).waitFor();
  const github = await rpc('query', 'github:forProject', { projectId });
  assert.deepEqual(github.repos, []);
  assert.equal(github.configured, false, 'verify unexpectedly has live GitHub configuration');
  const changelog = await rpc('query', 'github:changelog', { projectId, paginationOpts: { numItems: 20, cursor: null } });
  assert.deepEqual(changelog.page, []);
  await checkFit();
  await shot('dogfood-changelog-local');
};
