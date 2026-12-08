import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/* Ticking several inbox rows and acting on them together (KOB-52), as lists elsewhere do. A second person
   (../as-person.mts) mentions Verify Owner three times in #general (one row of three), asks them a question
   and assigns them an issue. Then, in the browser, each step read back from the server:
   - ticking the group and marking it read reads all three of its items, and nothing else;
   - ticking the group and the question and marking them done moves those four items, and nothing else;
   - Escape (Clear selection on a phone) lets go of the ticks;
   - the bar's Snooze puts the ticked row off, and on the Snoozed tab its Bring back now returns it;
   - on the Done tab a range of three (Shift on a desktop) goes back to open together, and only those;
   - Select all ticks every row shown, and changing tabs lets go of them.
   Run it with and without --phone. */

const skill = path.resolve(import.meta.dirname, '..');
const hub = path.resolve(skill, '../../../hub');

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
  const list = (done) => rpc('query', 'inbox:list', { workspaceId, done });

  /* ---- start from an empty open list: what earlier runs left goes to Done */
  const clear = async () => {
    for (const items of [await list(), await rpc('query', 'inbox:snoozed', { workspaceId })])
      for (let i = 0; i < items.length; i += 200)
        await rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: items.slice(i, i + 200).map((x) => x.n._id) });
  };
  await clear();

  const ws = await rpc('query', 'workspaces:get', { workspaceId });
  const me = ws.me;
  if (!(await rpc('query', 'members:list', { workspaceId })).some((m) => m.member.name === partner)) {
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId, role: 'admin' });
    assert.equal(as('mutation', 'rooms:enter', { code: display }).ok, true, 'the partner could not join');
  }
  const general = ws.channels.find((c) => !c.projectId && c.name === 'general');
  for (const ask of ['the venue list', 'the catering numbers', 'the guest list'])
    as('mutation', 'messages:send', { channelId: general._id, body: `<@${me._id}> can you check ${ask}? ${stamp}` });
  as('mutation', 'messages:send', { channelId: general._id, body: `<@${me._id}> are we confirmed for Friday? ${stamp}`, needsReply: true });
  as('mutation', 'issues:create', { projectId, title: `Book the photographer ${stamp}`, status: 'todo', assigneeId: me._id });

  const mine = (await list()).filter((i) => `${i.n.title} ${i.n.preview ?? ''}`.includes(stamp));
  const mentions = mine.filter((i) => i.n.kind === 'mention');
  const question = mine.find((i) => i.n.kind === 'question');
  const assigned = mine.find((i) => i.n.kind === 'assigned');
  assert.equal(mentions.length, 3, 'the three mentions did not arrive');
  assert.ok(question && assigned, 'the question or the assignment did not arrive');
  const ids = (items) => items.map((i) => i.n._id).sort();

  await page.goto(url(`/w/${workspaceId}/inbox`));
  await settle();
  const main = page.getByRole('main');
  const open = main.getByRole('grid', { name: 'Open inbox items' });
  await open.waitFor();
  const bar = page.getByRole('toolbar', { name: 'Selected inbox items' });
  // A row's tick is named after its title, and several mentions share one, so the group and the question are found
  // by what only their row holds: the group's toggle, and the waiting dot.
  const rowWith = (where, has) => where.locator('[data-slot=list-row]').filter({ has }).getByRole('checkbox');
  const tick = (where, row) =>
    row === group
      ? rowWith(where, page.getByRole('button', { name: new RegExp(`^(\\+2 more|Show less) from #${general.name}$`) }))
      : row === question.n.title
        ? where.locator('[data-slot=list-row][data-waiting]').getByRole('checkbox')
        : where.getByRole('checkbox', { name: `Select ${row}`, exact: true });
  const press = async (box, range = false) => {
    if (phone) return box.tap();
    if (range) await page.keyboard.down('Shift');
    await box.click();
    if (range) await page.keyboard.up('Shift');
  };
  const group = `#${general.name} (3 items)`;
  const toast = (text) => page.locator('[data-sonner-toast]', { hasText: text }).first();

  /* ---- a group's tick marks all of its items read, and only those */
  await press(tick(open, group));
  await bar.getByText('1 selected').waitFor();
  assert.match(page.url(), /\/inbox$/, 'ticking a row opened it');
  await shot(`inbox-select-one${tag}`);
  await bar.getByRole('button', { name: 'Mark read' }).click();
  await bar.waitFor({ state: 'hidden' });
  {
    const now = await list();
    const read = now.filter((i) => mine.some((m) => m.n._id === i.n._id) && i.n.readAt);
    assert.deepEqual(ids(read), ids(mentions), 'Mark read read something other than the group');
  }

  /* ---- the group and the question, done together */
  await press(tick(open, group));
  await press(tick(open, question.n.title));
  await bar.getByText('2 selected').waitFor();
  assert.equal(await bar.getByRole('button', { name: 'Mark read' }).count(), 1, 'Mark read is missing while the question is unread');
  await shot(`inbox-select-two${tag}`);
  await bar.getByRole('button', { name: 'Mark done' }).click();
  await toast('Moved 4 items to Done').waitFor();
  {
    const left = (await list()).filter((i) => mine.some((m) => m.n._id === i.n._id));
    assert.deepEqual(ids(left), ids([assigned]), 'Mark done moved something other than the four ticked items');
  }
  await bar.waitFor({ state: 'hidden' });

  /* ---- letting go */
  await press(tick(open, assigned.n.title));
  await bar.waitFor();
  if (phone) await bar.getByRole('button', { name: 'Clear selection' }).tap();
  else await page.keyboard.press('Escape');
  await bar.waitFor({ state: 'hidden' });
  assert.equal(await tick(open, assigned.n.title).isChecked(), false, 'the tick stayed after letting go');

  /* ---- snoozed from the bar, and brought back from the Snoozed tab's bar */
  await press(tick(open, assigned.n.title));
  await bar.getByRole('button', { name: 'Snooze' }).click();
  await page.getByRole('menuitem', { name: /^In 1 hour/ }).click();
  await toast('Snoozed 1 item until').waitFor();
  assert.deepEqual(ids(await rpc('query', 'inbox:snoozed', { workspaceId })), ids([assigned]), 'the bar did not snooze the ticked row');
  await main.getByRole('radio', { name: 'Snoozed' }).click();
  const snoozed = main.getByRole('grid', { name: 'Snoozed inbox items' });
  await press(tick(snoozed, assigned.n.title));
  await bar.getByText('1 selected').waitFor();
  assert.equal(await bar.getByRole('button', { name: 'Snooze' }).count(), 0, 'a snoozed row offers Snooze again');
  await shot(`inbox-select-snoozed${tag}`);
  await bar.getByRole('button', { name: 'Bring back now' }).click();
  await main.getByText('Nothing snoozed').waitFor();
  {
    const back = (await list()).find((i) => i.n._id === assigned.n._id);
    assert.ok(back && !back.n.snoozedUntil, 'Bring back now did not return the row');
  }

  /* ---- on the Done tab, a range of three goes back to open together */
  const done = await list(true);
  assert.ok(done.length >= 4, 'the Done tab is missing items');
  await main.getByRole('radio', { name: 'Done' }).click();
  const doneList = main.getByRole('grid', { name: 'Done inbox items' });
  await doneList.waitFor();
  const boxes = doneList.getByRole('checkbox');
  await boxes.nth(2).waitFor();
  await press(boxes.nth(0));
  if (phone) {
    await press(boxes.nth(1));
    await press(boxes.nth(2));
  } else await press(boxes.nth(2), true);
  await bar.getByText('3 selected').waitFor();
  assert.equal(await bar.getByRole('button', { name: 'Mark done' }).count(), 0, 'a done row offers Mark done');
  await shot(`inbox-select-done${tag}`);
  await bar.getByRole('button', { name: 'Move back to open' }).click();
  await toast('Moved 3 items back to open').waitFor();
  {
    const back = new Set((await list()).map((i) => i.n._id));
    assert.deepEqual(
      done.slice(0, 4).map((i) => back.has(i.n._id)),
      [true, true, true, false],
      'Move back to open moved something other than the three ticked rows',
    );
  }

  /* ---- Select all on the Open tab, which now has several rows, then a tab change lets go */
  await main.getByRole('radio', { name: 'Open' }).click();
  await open.waitFor();
  await page.waitForTimeout(600);
  const openBoxes = open.getByRole('checkbox');
  const shown = await openBoxes.count();
  assert.ok(shown >= 2, `the Open tab has ${shown} rows`);
  await press(openBoxes.nth(0));
  await bar.getByRole('button', { name: `Select all ${shown}` }).click();
  await bar.getByText(`${shown} selected`).waitFor();
  assert.equal(await open.getByRole('checkbox', { checked: false }).count(), 0, 'Select all left a row unticked');
  await shot(`inbox-select-all${tag}`);
  await main.getByRole('radio', { name: 'Done' }).click();
  await bar.waitFor({ state: 'hidden' });
  await doneList.waitFor();
  assert.equal(await doneList.getByRole('checkbox', { checked: true }).count(), 0, 'ticks carried over to another tab');

  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1, 'the page scrolls sideways');
  await clear();
};
