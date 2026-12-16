import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

/* The inbox as a person meets it once others are busy (KOB-37). A second person (../as-person.mts) mentions
   Verify Owner three times in #general, asks them a question there, asks a question that mentions nobody,
   and assigns them an issue; a published form gets three responses. Then, in the browser:
   - items group by where they came from, and the sidebar badge counts rows, the same as unreadCount;
   - a group's Mark done moves that group and nothing else, and Undo brings it back;
   - snoozing takes an item out of the list and the badge, and Bring back now returns it unread;
   - a question with no activity for a week sits under Older, out of the badge;
   - Mark all done says how many it moves, moves exactly those, and Undo brings them back;
   - the question that mentioned nobody says "No one mentioned" in chat, and reached no inbox.
   Run it with and without --phone. On a desktop a row's quick actions show when it is hovered; on a phone they are
   in its one menu. */

const skill = path.resolve(import.meta.dirname, '..');
const hub = path.resolve(skill, '../../../hub');
const hubRequire = createRequire(path.join(hub, 'package.json'));

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const phone = (page.viewportSize()?.width ?? 1280) < 768;
  const tag = phone ? '-phone' : '';
  const partner = 'Verify Partner';
  const as = (kind, fn, args = {}) =>
    JSON.parse(
      execFileSync(process.execPath, ['--import', 'tsx', path.join(skill, 'as-person.mts'), state.schema, partner, kind, fn, JSON.stringify(args)], {
        cwd: hub,
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .at(-1),
    );
  const { workspaceId, projectId } = state.ids;
  const stamp = Date.now().toString(36);

  /* ---- start from an empty open list: what earlier runs left goes to Done */
  const clear = async () => {
    for (const list of [await rpc('query', 'inbox:list', { workspaceId }), await rpc('query', 'inbox:snoozed', { workspaceId })])
      for (let i = 0; i < list.length; i += 200)
        await rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: list.slice(i, i + 200).map((x) => x.n._id) });
  };
  await clear();

  /* ---- a second person, an admin, so they can assign issues */
  const ws = await rpc('query', 'workspaces:get', { workspaceId });
  const me = ws.me;
  if (!(await rpc('query', 'members:list', { workspaceId })).some((m) => m.member.name === partner)) {
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId, role: 'admin' });
    assert.equal(as('mutation', 'rooms:enter', { code: display }).ok, true, 'the partner could not join');
  }
  const general = ws.channels.find((c) => !c.projectId && c.name === 'general');

  /* ---- what fills an inbox */
  for (const ask of ['the venue list', 'the catering numbers', 'the guest list'])
    as('mutation', 'messages:send', { channelId: general._id, body: `<@${me._id}> can you check ${ask}? ${stamp}` });
  as('mutation', 'messages:send', { channelId: general._id, body: `<@${me._id}> are we confirmed for Friday? ${stamp}`, needsReply: true });
  const unasked = `Does anyone know the venue's wifi password? ${stamp}`;
  as('mutation', 'messages:send', { channelId: general._id, body: unasked, needsReply: true });
  const assignedTitle = `Book the photographer ${stamp}`;
  as('mutation', 'issues:create', { projectId, title: assignedTitle, status: 'todo', assigneeId: me._id });

  const databaseId = await rpc('mutation', 'databases:create', {
    workspaceId,
    projectId,
    name: `RSVPs ${stamp}`,
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const formName = `RSVP ${stamp}`;
  const formId = await rpc('mutation', 'databaseForms:save', {
    databaseId,
    name: formName,
    fields: [{ propertyId: 'title', label: 'Your name', help: '', required: true }],
    defaults: {},
    thankYou: 'See you there.',
  });
  await rpc('mutation', 'databaseForms:publish', { databaseId, formId, enabled: true });
  // Responses reach the people watching the database.
  await rpc('mutation', 'databaseForms:watch', { databaseId, watching: true });
  const token = (await rpc('query', 'databaseForms:list', { databaseId })).find((f) => f._id === formId).token;
  for (const name of ['Asha', 'Ben', 'Chen']) {
    const res = await fetch(url(`/api/forms/${token}`), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: name }) });
    assert.equal(res.status, 200, `the form refused ${name}: ${res.status}`);
  }

  /* ---- a question from a week ago: backdated on the loopback test database, the only way to age one */
  as('mutation', 'messages:send', { channelId: general._id, body: `<@${me._id}> did the deposit go through? ${stamp}`, needsReply: true });
  const stale = (await rpc('query', 'inbox:list', { workspaceId })).find((i) => i.n.kind === 'question' && i.n.preview?.includes('deposit'));
  assert.ok(stale, 'the old question did not arrive');
  const database = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname), 'verification requires a loopback database');
  const sql = hubRequire('postgres')(database, { max: 1, onnotice: () => {} });
  await sql`update ${sql(state.schema)}.documents set creation_time = ${Date.now() - 8 * 24 * 3_600_000} where id = ${stale.n._id}`;
  await sql.end();

  /* ---- the server's view: rows by source, and a badge that counts rows */
  const listed = (await rpc('query', 'inbox:list', { workspaceId })).filter((i) => i.n.preview?.includes(stamp) || i.n.title.includes(stamp));
  const open = listed.filter((i) => !i.older);
  const sources = new Map();
  for (const i of open) sources.set(i.source.key, [...(sources.get(i.source.key) ?? []), i]);
  const mentions = [...sources.values()].find((g) => g[0].source.kind === 'channel' && g[0].n.kind === 'mention');
  const forms = [...sources.values()].find((g) => g[0].source.kind === 'form');
  assert.equal(mentions?.length, 3, `the mentions are ${mentions?.length ?? 0} rows' worth, not one row of 3`);
  assert.equal(forms?.length, 3, `the form responses are not one row of 3 (${forms?.length ?? 0})`);
  assert.equal(forms[0].n.kind, 'form_response', 'a form response is not its own kind');
  assert.ok(open.some((i) => i.n.kind === 'question' && i.source.key.endsWith(':question')), 'the question shares a row');
  assert.ok(open.some((i) => i.n.kind === 'assigned' && `${i.n.title} ${i.n.preview ?? ''}`.includes(assignedTitle)), 'the assignment did not arrive');
  assert.ok(!listed.some((i) => i.n.preview?.includes('wifi')), 'the question that mentioned nobody reached Verify Owner');
  assert.equal(listed.filter((i) => i.older).length, 1, 'the week-old question is not Older');
  const badgeRows = new Set(open.filter((i) => !i.n.readAt).map((i) => i.source.key)).size;
  assert.equal(await rpc('query', 'inbox:unreadCount', { workspaceId }), badgeRows, 'the badge does not count rows');

  /* ---- the page */
  await page.goto(url(`/w/${workspaceId}/inbox`));
  await settle();
  const main = page.getByRole('main');
  const list = main.getByRole('grid', { name: 'Open inbox items' });
  await list.waitFor();
  const rowOf = (locator) => locator.locator('xpath=ancestor::*[@data-slot="list-row"][1]');
  const badge = async () => {
    if (phone) return rpc('query', 'inbox:unreadCount', { workspaceId });
    const label = page.getByLabel(/^\d+ unread$/);
    return (await label.count()) ? Number((await label.first().getAttribute('aria-label')).split(' ')[0]) : 0;
  };
  assert.equal(await badge(), badgeRows, 'the sidebar badge disagrees with the rows');
  // The band greets the person; there is no count sentence (spec 7, Inbox).
  await page.locator('[data-slot=inbox-greeting]').getByText(/^(Up late|Good (morning|afternoon|evening)), /).waitFor();
  const groupName = `#${general.name} (3 items)`;
  const formGroup = `${formName} (3 items)`;
  // A row's actions: its own buttons on a hovered row on a desktop, one menu on a phone.
  const quick = async (name) => {
    // Hidden until the row is hovered, so the row is found through the hidden button.
    await rowOf(main.getByRole('button', { name, exact: true, includeHidden: true })).hover();
    await main.getByRole('button', { name, exact: true }).click();
  };
  const act = async (row, action) => {
    if (!phone) return quick(`${action}: ${row}`);
    await main.getByRole('button', { name: `Actions for ${row}`, exact: true }).click();
    // An item's name ends with its shortcut key, if it has one.
    return page.getByRole('menuitem', { name: new RegExp(`^${action}`) }).click();
  };
  const snoozeIn = async (row) => {
    if (phone) {
      await main.getByRole('button', { name: `Actions for ${row}`, exact: true }).click();
      await page.getByRole('menuitem', { name: /^Snooze/ }).click();
    } else await quick(`Snooze: ${row}`);
    await page.getByRole('menuitem', { name: /^In 1 hour/ }).click();
  };
  const generalToggle = main.getByRole('button', { name: `+2 more from #${general.name}` });
  await generalToggle.waitFor();
  await shot(`inbox-grouped${tag}`);

  // The group opens to show the rest, as rows under it.
  await generalToggle.click();
  await main.getByRole('button', { name: `Show less from #${general.name}` }).waitFor();
  assert.equal(await main.locator('.inbox-nested').count(), 2, 'the open group does not show its other two items');
  await shot(`inbox-group-open${tag}`);

  /* ---- Mark done on a group moves that group only */
  const before = (await rpc('query', 'inbox:list', { workspaceId })).length;
  await act(groupName, 'Mark done');
  const undo = (text) => page.locator('[data-sonner-toast]', { hasText: text }).getByRole('button', { name: 'Undo' });
  await undo('Moved 3 items to Done').waitFor();
  await main.getByRole('button', { name: `Show less from #${general.name}` }).waitFor({ state: 'detached' });
  assert.equal((await rpc('query', 'inbox:list', { workspaceId })).length, before - 3, 'Mark done on the group moved more or less than the group');
  await main.getByRole('button', { name: `Actions for ${formGroup}` }).waitFor({ state: 'attached' });
  await undo('Moved 3 items to Done').click();
  await main.getByRole('button', { name: new RegExp(`^(\\+2 more|Show less) from #${general.name}$`) }).waitFor();
  assert.equal((await rpc('query', 'inbox:list', { workspaceId })).length, before, 'Undo did not bring the group back');

  /* ---- snooze: out of the list and the badge, then back unread */
  const assigned = open.find((i) => i.n.kind === 'assigned').n.title;
  const badgeBefore = await rpc('query', 'inbox:unreadCount', { workspaceId });
  await snoozeIn(assigned);
  await page.getByText(/^Snoozed 1 item until/).waitFor();
  // The Snoozed segment shows only while something is snoozed.
  const segment = (name) => page.getByRole('radio', { name, exact: true });
  await segment('Snoozed').waitFor();
  assert.equal(await rpc('query', 'inbox:unreadCount', { workspaceId }), badgeBefore - 1, 'a snoozed item still counts in the badge');
  await segment('Snoozed').click();
  const snoozedList = main.getByRole('grid', { name: 'Snoozed inbox items' });
  await snoozedList.getByText(assigned).waitFor();
  await snoozedList.getByText(/^Back /).first().waitFor();
  await shot(`inbox-snoozed${tag}`);
  if (phone) {
    await main.getByRole('button', { name: `Actions for ${assigned}`, exact: true }).click();
    await page.getByRole('menuitem', { name: 'Bring back now' }).click();
  } else await quick(`Bring back now: ${assigned}`);
  await main.getByText('Nothing snoozed').waitFor();
  await segment('Open').click();
  await list.getByText(assigned).waitFor();
  const woken = (await rpc('query', 'inbox:list', { workspaceId })).find((i) => i.n.title === assigned);
  assert.ok(woken && !woken.n.readAt && !woken.n.snoozedUntil, 'the item did not come back unread');

  /* ---- Older: a week-old question, apart and out of the badge */
  // Older is a collapsed group at the foot of the list; opening it adds the one week-old question.
  const rows = list.locator('[data-slot=list-row]');
  const shownBefore = await rows.count();
  const olderToggle = main.getByRole('button', { name: /^Older than a week/ });
  await olderToggle.click();
  await page.waitForFunction(
    ([n]) => document.querySelectorAll('[data-slot=list-row]').length === n + 1,
    [shownBefore],
  );
  const olderRow = rows.last();
  await olderRow.getByText(stale.n.title, { exact: true }).first().waitFor();
  await olderRow.scrollIntoViewIfNeeded();
  await shot(`inbox-older${tag}`);

  /* ---- Mark all done says how many, moves exactly those, and can be undone */
  const now = (await rpc('query', 'inbox:list', { workspaceId })).filter((i) => !i.older);
  await page.getByRole('button', { name: 'Mark all done', exact: true }).click();
  const dialog = page.getByRole('alertdialog', { name: 'Mark all done?' });
  await dialog.waitFor();
  await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  await dialog.getByText(`This moves ${now.length} items to Done`).waitFor();
  await shot(`inbox-mark-all${tag}`);
  await dialog.getByRole('button', { name: `Mark ${now.length} items done` }).click();
  await page.getByText('Nothing needs you').waitFor();
  const after = await rpc('query', 'inbox:list', { workspaceId });
  assert.deepEqual(after.map((i) => i.n._id), [stale.n._id], 'Mark all moved something other than what the page showed');
  assert.equal(await rpc('query', 'inbox:unreadCount', { workspaceId }), 0, 'the badge still counts after Mark all');
  await shot(`inbox-caught-up${tag}`);
  await undo(`Moved ${now.length} items to Done`).click();
  // The week-old question keeps the list up, so wait for the band to stop saying nothing needs you.
  await page.getByText('Nothing needs you').waitFor({ state: 'detached' });
  assert.equal((await rpc('query', 'inbox:list', { workspaceId })).length, now.length + 1, 'Undo did not bring everything back');

  /* ---- the question that asked nobody says so where it was asked */
  await page.goto(url(`/w/${workspaceId}/chat/${general._id}`));
  await settle();
  // The smallest part of the page holding both the question and its chip: the message itself.
  const asked = page.getByRole('main').locator('*').filter({ hasText: unasked }).filter({ hasText: 'No one mentioned' }).last();
  await asked.waitFor();
  await asked.scrollIntoViewIfNeeded();
  await shot(`inbox-no-one-asked${tag}`);

  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1, 'a page scrolls sideways');
  await clear();
};
