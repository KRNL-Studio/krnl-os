import assert from 'node:assert/strict';

/** KOB-66: giving an issue to an agent asks first, on the issue page, in a list row and in New issue. Cancel and
 *  Escape change nothing, "Don't ask again" stops the question, and the Agents page turns it back on. A named agent's
 *  question names its host's device; an agent with no runner starts nothing, so it is not asked about; a dev mode
 *  site that gives pins to an agent says each pin starts a run. A disposable device agent stands in; its key stays in
 *  memory and is revoked at the end. No CLI or model is ever started. */
export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'this journey needs the real local API');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(state.url).hostname));
  const { workspaceId, projectId } = state.ids;
  const stamp = Date.now().toString(36);
  const own = `scout${stamp}`;
  const device = `verify-${stamp}`;
  const host = `${own}@${device}`;
  const isPhone = page.viewportSize().width < 768;
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'page overflows the viewport');
  const skipped = () => page.evaluate(() => JSON.parse(localStorage.getItem('atlas.runConfirm.skip') ?? '[]'));
  /** A screenshot once sheets and lists have finished sliding in, so it shows what a person sees. */
  const still = async (name) => {
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
    await shot(name);
  };

  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: `Assign confirm ${stamp}` });
  let inboxKey;
  const agent = async (action, args = {}, as = host, key = credential.key) => {
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${key}` },
      body: JSON.stringify({ agent: as, action, args }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, `${action} failed: ${body.error?.message ?? response.status}`);
    return body.result;
  };

  try {
    await agent('runner_poll', { device, agents: [host], sealed: true, platform: 'linux', kit: 'verify-assign-confirm' });
    const scout = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === host);
    assert.ok(scout, 'the device agent did not join');
    const runsOn = async (issueId) => (await rpc('query', 'runs:list', { workspaceId })).filter((r) => r.run.issueId === issueId);
    const assignee = async (issueId) => (await rpc('query', 'issues:get', { issueId })).issue.assigneeId;
    const newIssue = (title) => rpc('mutation', 'issues:create', { projectId, title });
    const ask = page.getByRole('dialog', { name: 'Start a run?' });
    const pick = async (where, name) => {
      await where.getByRole('button', { name: /Assign someone|Change assignee/ }).click();
      await page.getByRole('menuitem', { name: new RegExp(`^${name}`) }).click();
    };
    const pickScout = (where) => pick(where, host);
    /** The issue page's properties: beside the issue on a desktop, in a sheet on a phone. */
    const properties = async () => {
      if (!isPhone) return page;
      await page.getByRole('button', { name: 'Issue properties', exact: true }).click();
      return page.getByRole('dialog', { name: 'Issue properties', exact: true });
    };

    await page.goto(url(state.routes.issues));
    await settle();
    await page.evaluate(() => localStorage.removeItem('atlas.runConfirm.skip'));

    // On the issue page: the question names the agent and its device; Cancel and Escape change nothing.
    const a = await newIssue(`Assign confirm A ${stamp}`);
    await page.goto(url(`${state.routes.issues}/${a.id}`));
    await settle();
    let where = await properties();
    await pickScout(where);
    await ask.waitFor();
    await ask.getByText(`This starts a run of ${own} on ${device}.`, { exact: true }).waitFor();
    await ask.getByText('Cancel leaves the issue unassigned.', { exact: false }).waitFor();
    await ask.getByRole('button', { name: 'Assign and start run', exact: true }).waitFor();
    await fits();
    await still('assign-confirm-asks');
    await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
    await ask.waitFor({ state: 'hidden' });
    await pickScout(where);
    await ask.waitFor();
    await page.keyboard.press('Escape');
    await ask.waitFor({ state: 'hidden' });
    await settle();
    assert.equal(await assignee(a.id), undefined, 'cancelling assigned the issue');
    assert.equal((await runsOn(a.id)).length, 0, 'cancelling started a run');
    await where.getByRole('button', { name: 'Unassigned. Assign someone', exact: true }).waitFor();

    // Confirming assigns it and starts exactly one run.
    await pickScout(where);
    await ask.getByRole('button', { name: 'Assign and start run', exact: true }).click();
    await ask.waitFor({ state: 'hidden' });
    await where.getByRole('button', { name: `Assigned to ${host}. Change assignee`, exact: true }).waitFor();
    await settle();
    assert.equal(await assignee(a.id), scout.member._id);
    const started = await runsOn(a.id);
    assert.equal(started.length, 1, 'confirming did not start exactly one run');
    assert.equal(started[0].run.status, 'queued');
    // Picking the agent it already has starts nothing, so it does not ask.
    await pickScout(where);
    assert.equal(await ask.count(), 0, 'asked about the assignee it already has');
    if (isPhone) await page.keyboard.press('Escape');
    await page.reload();
    await settle();
    where = await properties();
    await where.getByRole('button', { name: `Assigned to ${host}. Change assignee`, exact: true }).waitFor();
    if (isPhone) await page.keyboard.press('Escape');

    // New issue asks when it is created, not when the agent is picked; Back keeps what was written.
    await page.goto(url(state.routes.issues));
    await settle();
    await page.getByRole('button', { name: /New issue/ }).click();
    const create = page.getByRole('dialog', { name: 'New issue' });
    const bTitle = `Assign confirm B ${stamp}`;
    await create.getByPlaceholder('Issue title').fill(bTitle);
    await pickScout(create);
    assert.equal(await ask.count(), 0, 'New issue asked before anything was created');
    await create.getByRole('button', { name: /Create issue/ }).click();
    await ask.waitFor();
    await ask.getByRole('button', { name: 'Create and start run', exact: true }).waitFor();
    await still('assign-confirm-new-issue');
    await ask.getByRole('button', { name: 'Back to issue', exact: true }).click();
    await ask.waitFor({ state: 'hidden' });
    assert.equal(await create.getByPlaceholder('Issue title').inputValue(), bTitle, 'Back lost the new issue');
    assert.ok(!(await rpc('query', 'issues:list', { projectId })).rows.some((r) => r.issue.title === bTitle), 'Back created the issue');
    await create.getByRole('button', { name: /Create issue/ }).click();
    await ask.getByRole('button', { name: 'Create and start run', exact: true }).click();
    await create.waitFor({ state: 'hidden' });
    const b = (await rpc('query', 'issues:list', { projectId })).rows.find((r) => r.issue.title === bTitle);
    assert.equal(b?.issue.assigneeId, scout.member._id, 'the new issue was not given to the agent');
    assert.equal((await runsOn(b.issue._id)).length, 1);

    // "Don't ask again" (from a list row on a desktop, the issue page on a phone): the next one is assigned at once.
    const c = await newIssue(`Assign confirm C ${stamp}`);
    const d = await newIssue(`Assign confirm D ${stamp}`);
    const placeOf = async (issue, title) => {
      if (isPhone) {
        await page.goto(url(`${state.routes.issues}/${issue.id}`));
        await settle();
        return properties();
      }
      await page.goto(url(state.routes.issues));
      await settle();
      return page.getByRole('group', { name: `${issue.key}: ${title}`, exact: true });
    };
    where = await placeOf(c, `Assign confirm C ${stamp}`);
    await pickScout(where);
    await ask.getByRole('checkbox', { name: `Don’t ask again for this agent (${own})` }).check();
    await ask.getByRole('button', { name: 'Assign and start run', exact: true }).click();
    await ask.waitFor({ state: 'hidden' });
    await where.getByRole('button', { name: new RegExp(`^Assigned to ${host}\\. Change assignee`) }).waitFor();
    assert.deepEqual(await skipped(), [scout.member._id]);
    if (isPhone) await page.keyboard.press('Escape');
    where = await placeOf(d, `Assign confirm D ${stamp}`);
    await pickScout(where);
    await where.getByRole('button', { name: new RegExp(`^Assigned to ${host}\\. Change assignee`) }).waitFor();
    assert.equal(await ask.count(), 0, 'asked after "Don’t ask again"');
    await settle();
    assert.equal(await assignee(d.id), scout.member._id);
    assert.equal((await runsOn(d.id)).length, 1);
    if (isPhone) await page.keyboard.press('Escape');

    // The Agents page lists it, and Ask again turns the question back on.
    await page.goto(url(state.routes.agents));
    await settle();
    const list = page.getByRole('button', { name: 'Started without asking (1)', exact: true });
    await list.click();
    const again = page.getByRole('button', { name: `Ask again: ${host}`, exact: true });
    await again.waitFor();
    await fits();
    await still('assign-confirm-agents-list');
    await again.click();
    await list.waitFor({ state: 'hidden' });
    assert.deepEqual(await skipped(), []);
    await page.reload();
    await settle();
    assert.equal(await list.count(), 0, 'the agent is still listed after Ask again');

    const e = await newIssue(`Assign confirm E ${stamp}`);
    where = await placeOf(e, `Assign confirm E ${stamp}`);
    await pickScout(where);
    await ask.waitFor();
    await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
    await ask.waitFor({ state: 'hidden' });
    await settle();
    assert.equal(await assignee(e.id), undefined);
    assert.equal((await runsOn(e.id)).length, 0);
    await still('assign-confirm-asks-again');

    // A named agent runs on its host's device, which its name does not say; the question names it.
    const named = `Scout ${stamp}`;
    await rpc('mutation', 'agents:createAgent', { workspaceId, name: named, hostId: scout.member._id });
    const f = await newIssue(`Assign confirm F ${stamp}`);
    await page.goto(url(`${state.routes.issues}/${f.id}`));
    await settle();
    where = await properties();
    await pick(where, named);
    await ask.getByText(`This starts a run of ${named} on ${device}.`, { exact: true }).waitFor();
    await still('assign-confirm-named-agent');
    await ask.getByRole('button', { name: 'Cancel', exact: true }).click();
    await ask.waitFor({ state: 'hidden' });
    if (isPhone) await page.keyboard.press('Escape');

    // An agent with no runner only finds the issue in its inbox, as a person would, so it is given it at once.
    // A key made by hand speaks as its first name only (KOB-13), so this agent has a key of its own.
    const inbox = `inbox${stamp}@no-runner`;
    inboxKey = await rpc('mutation', 'keys:create', { workspaceId, label: `Assign confirm inbox ${stamp}` });
    await agent('checkin', {}, inbox, inboxKey.key);
    const inboxId = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === inbox).member._id;
    const g = await newIssue(`Assign confirm G ${stamp}`);
    await page.goto(url(`${state.routes.issues}/${g.id}`));
    await settle();
    where = await properties();
    await pick(where, inbox);
    await where.getByRole('button', { name: `Assigned to ${inbox}. Change assignee`, exact: true }).waitFor();
    assert.equal(await ask.count(), 0, 'asked about an agent that starts no run');
    await settle();
    assert.equal(await assignee(g.id), inboxId);
    assert.equal((await runsOn(g.id)).length, 0);
    if (isPhone) await page.keyboard.press('Escape');

    // Choosing who a dev mode site's pins go to starts nothing, so it does not ask, and says what each pin will do.
    await page.goto(url(`${state.routes.project}/devmode`));
    await settle();
    await page.getByRole('button', { name: 'Add a site', exact: true }).click();
    const site = page.getByRole('form', { name: 'Add a site', exact: true });
    await pickScout(site);
    await site.getByText(`Each pin added here starts a run of ${own} on ${device}, as the person who adds it. Dev mode does not ask first.`, { exact: true }).waitFor();
    assert.equal(await ask.count(), 0, 'the site form asked as if choosing started a run');
    await fits();
    await still('assign-confirm-devmode-site');
    await site.getByRole('button', { name: 'Cancel', exact: true }).click();
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
    if (inboxKey) await rpc('mutation', 'keys:revoke', { keyId: inboxKey.id });
  }
};
