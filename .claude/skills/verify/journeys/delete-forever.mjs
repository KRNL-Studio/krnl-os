import assert from 'node:assert/strict';

/* Deleting for good, as a person does it (KOB-35). In a workspace of its own: an archived page from the project's
   Archive; a board restored from there; a channel renamed, archived, restored and deleted from its settings; a
   database from its menu; an issue from its page's "⋯"; and a project archived from its settings, its knowledge moved
   to another project, then deleted from Settings, Archive. Each step is read back from the API. Run it with and
   without --phone. An account may create three workspaces (WORKSPACE_CAP), and a workspace cannot be deleted at
   once, so each width keeps one Quarry: made on the first run, emptied at the end of every run and used again. */

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const phone = (page.viewportSize()?.width ?? 1280) < 500;
  const tag = phone ? '-phone' : '';
  const name = phone ? 'Quarry (phone)' : 'Quarry';
  const workspaceId =
    (await rpc('query', 'workspaces:mine')).find((w) => w.name === name && w.role === 'owner')?._id ??
    (await rpc('mutation', 'workspaces:create', { name }));
  try {
    await journey(workspaceId);
  } finally {
    // Empty it again, whether the run passed or not: each project that is left goes, archived first as deleting
    // one asks, and with it everything in it.
    try {
      for (const { project } of (await rpc('query', 'workspaces:get', { workspaceId })).projects) {
        if (project.status !== 'archived') await rpc('mutation', 'projects:update', { projectId: project._id, status: 'archived' });
        await rpc('mutation', 'deleteForever:remove', { target: { kind: 'project', id: project._id }, confirm: project.name });
      }
    } catch (e) {
      console.warn(`could not empty ${name}: ${e.message}`);
    }
  }

  async function journey(workspaceId) {
    const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Plans' });
    const base = `/w/${workspaceId}/p/${projectId}`;
    const main = page.getByRole('main');
    const archiveAction = async (name, action) => {
      await main.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
      await page.getByRole('menuitem', { name: action, exact: true }).click();
    };
    const channelSettings = async (name) => {
      await page.getByRole('button', { name: 'Channel settings' }).click();
      await page.getByRole('dialog', { name: `#${name}` }).waitFor();
    };
    const channel = async (id, name) => {
      await page.goto(url(`${base}/chat/${id}`));
      await settle();
      await channelSettings(name);
    };
    const dialog = page.getByRole('dialog');
    // Deleting for good asks on an alert dialog: no click outside closes it.
    const ask = page.getByRole('alertdialog');
    const noSideways = async (where) =>
      assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1, `${where} scrolls sideways`);
    /** Waits for `locator` to hold the focus: the dialog moves it on the next frame. */
    const focused = async (locator, what) => {
      const el = await locator.elementHandle();
      const ok = await page
        .waitForFunction((target) => target === document.activeElement, el, { timeout: 2000 })
        .then(() => true, () => false);
      if (ok) return;
      const now = await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 120) ?? 'nothing');
      assert.fail(`${what} does not have the focus; ${now} has it`);
    };
    /** Deletes once the count is in, then waits for the dialog to close. A project or a database asks for its name
     * first (`typed`); anything else is a plain confirm with no name to type. `opened` is false when something was
     * already done inside the question, so where the focus is now says nothing about how it opened. */
    const confirm = async (name, picture, { opened = true, typed = false, verb = 'Delete forever' } = {}) => {
      const button = ask.getByRole('button', { name: verb, exact: true });
      await button.waitFor();
      // Cancel comes first, not the name field or Delete forever, and keeps the focus once the count is in.
      if (opened) await focused(ask.getByRole('button', { name: 'Cancel' }), 'Cancel in the delete question');
      if (typed) await ask.getByLabel(`Type ${name} to confirm`).fill(name);
      else assert.equal(await ask.getByRole('textbox').count(), 0, `deleting ${name} asks for something to be typed`);
      await noSideways('the delete dialog');
      assert.ok(await button.isEnabled(), typed ? 'Delete forever stays off with the name typed' : 'Delete forever is off');
      // The question fades in; the picture shows it once every animation in it has finished, as a person sees it.
      await ask.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
      if (picture) await shot(`${picture}${tag}`);
      await button.click();
      await ask.waitFor({ state: 'detached' });
    };

    /* ---- an archived page, deleted from the project's Archive */
    const docId = await rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Old brief' });
    await rpc('mutation', 'docs:update', { docId, archived: true });
    const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Old map' });
    await rpc('mutation', 'boards:update', { boardId, archived: true });
    await page.goto(url(`${base}/archive`));
    await settle();
    await main.getByText('Archived projects and workspace channels are in').waitFor();
    await main.getByRole('region', { name: 'Pages' }).getByText('Old brief').waitFor();
    await main.getByRole('region', { name: 'Canvases' }).getByText('Old map').waitFor();
    await noSideways('the project archive');
    await shot(`archive-project${tag}`);
    await archiveAction('Old brief', 'Delete forever');
    await confirm('Old brief', 'delete-doc-dialog');
    await main.getByText('Old brief').waitFor({ state: 'detached' });
    assert.equal(await rpc('query', 'docs:get', { docId }), null, 'the page is still there');

    /* ---- an archived board, restored */
    await archiveAction('Old map', 'Restore');
    await main.getByText('Old map').waitFor({ state: 'detached' });
    const { boards } = await rpc('query', 'boards:list', { workspaceId, projectId });
    assert.ok(boards.some((b) => b._id === boardId), 'the board is not back');

    /* ---- a channel: renamed, archived, restored, deleted, from its settings */
    const ws = await rpc('query', 'workspaces:get', { workspaceId });
    const channelId = await rpc('mutation', 'channels:create', { workspaceId, projectId, name: 'venues' });
    await rpc('mutation', 'messages:send', { channelId, body: 'Shortlist of venues' });
    await channel(channelId, 'venues');
    await dialog.getByLabel('Name').fill('venue-shortlist');
    await dialog.getByLabel('Topic').fill('Where the launch happens');
    await shot(`channel-settings${tag}`);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await dialog.waitFor({ state: 'detached' });
    const renamed = (await rpc('query', 'workspaces:get', { workspaceId })).channels.find((c) => c._id === channelId);
    assert.deepEqual([renamed?.name, renamed?.topic], ['venue-shortlist', 'Where the launch happens']);
    await channelSettings('venue-shortlist');
    await dialog.getByRole('button', { name: 'Archive', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.waitForURL((u) => !u.pathname.endsWith(channelId));
    assert.ok(!(await rpc('query', 'workspaces:get', { workspaceId })).channels.some((c) => c._id === channelId), 'still listed');
    await page.goto(url(`${base}/archive`));
    await settle();
    await main.getByRole('region', { name: 'Channels' }).getByText('#venue-shortlist').waitFor();
    await archiveAction('#venue-shortlist', 'Restore');
    await main.getByText('#venue-shortlist').waitFor({ state: 'detached' });
    assert.ok((await rpc('query', 'workspaces:get', { workspaceId })).channels.some((c) => c._id === channelId), 'not restored');
    await channel(channelId, 'venue-shortlist');
    await dialog.getByRole('button', { name: 'Delete forever' }).click();
    await confirm('#venue-shortlist', 'delete-channel-dialog');
    await page.waitForURL((u) => !u.pathname.endsWith(channelId));
    assert.equal(await rpc('query', 'messages:channel', { channelId }).catch(() => null), null, 'the channel is still there');
    // #general takes no rename, archive or delete.
    const general = ws.channels.find((c) => c.projectId === projectId && c.name === 'general');
    await channel(general._id, 'general');
    assert.equal(await dialog.getByLabel('Name').count(), 0, '#general can be renamed');
    assert.equal(await dialog.getByRole('button', { name: 'Archive', exact: true }).count(), 0, '#general can be archived');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    /* ---- a database, from its menu */
    const databaseId = await rpc('mutation', 'databases:create', { workspaceId, projectId, name: 'Suppliers' });
    await page.goto(url(`${base}/databases/${databaseId}`));
    await settle();
    await page.getByRole('button', { name: 'Database actions' }).first().click();
    await page.getByRole('menuitem', { name: 'Delete forever' }).click();
    await confirm('Suppliers', 'delete-database-dialog', { typed: true });
    await page.waitForURL((u) => u.pathname.endsWith('/docs'));
    assert.equal(await rpc('query', 'databases:get', { databaseId }).catch(() => null), null, 'the database is still there');

    /* ---- an issue, from its page's "⋯", by its key and title. It has no archive, so the question is
       "Delete LAU-2 “Book the hall”?", not forever. */
    const { id: issueId, key } = await rpc('mutation', 'issues:create', { projectId, title: 'Book the hall' });
    await page.goto(url(`${base}/issues/${issueId}`));
    await settle();
    const more = main.getByRole('button', { name: 'More actions', exact: true });
    // On a phone the "⋯" opens a sheet; its rows are menu items too.
    const deleteItem = page.getByRole('menuitem', { name: 'Delete…' });
    await more.click();
    await deleteItem.click();
    // Escape is Cancel: the question closes, nothing goes, and the focus is back on what opened it.
    await ask.getByRole('button', { name: 'Delete', exact: true }).waitFor();
    assert.equal(await ask.locator('[data-slot=dialog-title]').innerText(), `Delete ${key} “Book the hall”?`);
    await ask.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await shot(`delete-issue-dialog${tag}`);
    await focused(ask.getByRole('button', { name: 'Cancel' }), 'Cancel in the delete question');
    await page.keyboard.press('Escape');
    await ask.waitFor({ state: 'detached' });
    assert.notEqual(await rpc('query', 'issues:get', { issueId }).catch(() => null), null, 'Escape deleted the issue');
    await focused(more, 'More actions, after Escape');
    await more.click();
    await deleteItem.click();
    await confirm(key, undefined, { verb: 'Delete' });
    await page.waitForURL((u) => !u.pathname.endsWith(issueId));
    assert.equal(await rpc('query', 'issues:get', { issueId }).catch(() => null), null, 'the issue is still there');

    /* ---- a project: archived from its settings, its knowledge moved, then deleted from Settings, Archive */
    const spare = await rpc('mutation', 'projects:create', { workspaceId, name: 'Spare' });
    const kept = await rpc('mutation', 'docs:create', { workspaceId, projectId: spare, title: 'Keep this' });
    await page.goto(url(`/w/${workspaceId}/p/${spare}`));
    await settle();
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
    await page.getByRole('link', { name: 'Danger', exact: true }).click();
    await main.getByRole('button', { name: 'Archive', exact: true }).click();
    await page.waitForURL((u) => u.pathname.endsWith('/settings/archive'));
    await settle();
    await main.getByRole('grid', { name: 'Archived projects' }).waitFor();
    await noSideways('Settings, Archive');
    await shot(`settings-archive${tag}`);
    await archiveAction('Spare', 'Delete forever');
    await ask.getByText('Keep its docs, databases and canvases').waitFor();
    await ask.getByRole('button', { name: 'Delete forever' }).waitFor();
    await focused(ask.getByRole('button', { name: 'Cancel' }), 'Cancel in the delete question');
    // The system Select: open it, then choose (selectOption works on a native select only).
    await ask.getByLabel('Move them to').click();
    await page.getByRole('option', { name: 'Plans' }).click();
    await shot(`delete-project-move${tag}`);
    await ask.getByRole('button', { name: 'Move them' }).click();
    await ask.getByRole('status').filter({ hasText: 'Moved to Plans, in a folder named Spare.' }).waitFor({ timeout: 10_000 });
    assert.equal((await rpc('query', 'docs:get', { docId: kept }))?.doc.projectId, projectId, 'the page did not move');
    assert.equal(await ask.getByRole('button', { name: 'Move them' }).count(), 0, 'a finished move offers itself again');
    await confirm('Spare', 'delete-project-dialog', { opened: false, typed: true });
    await main.getByText('No archived projects or workspace channels').waitFor({ timeout: 10_000 });
    const left = (await rpc('query', 'workspaces:get', { workspaceId })).projects.some((p) => p.project._id === spare);
    assert.equal(left, false, 'the project is still there');
    assert.notEqual(await rpc('query', 'docs:get', { docId: kept }), null, 'the moved page went with the project');
    await shot(`settings-archive-empty${tag}`);
  }
};
