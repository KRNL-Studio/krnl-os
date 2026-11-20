import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

/* Leaving a workspace, as a person does it: Settings > General > Leave workspace (KOB-17). A sole owner is
   stopped and told why. Then a second person joins as a co-owner (../as-person.mts), Verify Owner leaves,
   and the API agrees: they are out, the device key they made is revoked, and what they wrote is still there
   under their name. Each run makes a workspace of its own, so run it with and without --phone. */

const skill = path.resolve(import.meta.dirname, '..');
const hub = path.resolve(skill, '../../../hub');

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const phone = (page.viewportSize()?.width ?? 1280) < 500;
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

  /* ---- a workspace with something in it: a message, and a device key */
  const name = phone ? 'Orchard (phone)' : 'Orchard';
  const workspaceId = await rpc('mutation', 'workspaces:create', { name });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Plans' });
  const channel = (await rpc('query', 'workspaces:get', { workspaceId })).channels.find((c) => c.projectId === projectId);
  const said = `LEAVECHECK ${Date.now()}`;
  await rpc('mutation', 'messages:send', { channelId: channel._id, body: said });
  const key = await rpc('mutation', 'keys:create', { workspaceId, label: 'Verify laptop' });

  /* ---- the only owner cannot leave, and is told what to do */
  await page.goto(url(`/w/${workspaceId}/settings`));
  await settle();
  const main = page.getByRole('main');
  await main.getByRole('heading', { name: 'Leave workspace' }).waitFor();
  const button = main.getByRole('button', { name: 'Leave workspace' });
  await button.scrollIntoViewIfNeeded();
  assert.equal(await button.isDisabled(), true, 'a sole owner can press Leave');
  await main.getByText(`You are the only owner of ${name}.`, { exact: false }).waitFor();
  await shot(`leave-sole-owner${tag}`);

  /* ---- with a second owner, the first can leave */
  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId, role: 'admin' });
  assert.equal(as('mutation', 'rooms:enter', { code: display }).ok, true, 'the partner could not join');
  const partnerId = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === partner).member._id;
  await rpc('mutation', 'members:setRole', { memberId: partnerId, role: 'owner' });
  await page.reload();
  await settle();
  await button.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent === 'Leave workspace' && !b.disabled));
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)) <= 1, 'Settings scrolls sideways');
  await shot(`leave-ready${tag}`);

  await button.click();
  const dialog = page.getByRole('alertdialog', { name: `Leave ${name}?` });
  await dialog.waitFor();
  // The dialog fades in: shoot it once it has.
  await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  await dialog.getByText('Devices you connected to it are disconnected').waitFor();
  await shot(`leave-confirm${tag}`);
  await dialog.getByRole('button', { name: 'Leave', exact: true }).click();
  await page.waitForURL((u) => !u.pathname.includes(workspaceId));
  await settle();
  await shot(`leave-done${tag}`);

  /* ---- a second view: the API, as Verify Owner and as the partner */
  const mine = await rpc('query', 'workspaces:mine');
  assert.ok(!mine.some((w) => w._id === workspaceId), 'the workspace is still listed as mine');
  assert.deepEqual(await rpc('query', 'members:list', { workspaceId }), [], 'Verify Owner still reads its members');
  const left = as('query', 'members:list', { workspaceId }).map((m) => m.member.name);
  assert.ok(left.includes(partner) && !left.includes('Verify Owner'), `members are ${left.join(', ')}`);
  const keys = as('query', 'keys:list', { workspaceId });
  assert.equal(keys.find((k) => k._id === key.id)?.revoked, true, 'the device key still works');
  const feed = as('query', 'messages:list', { channelId: channel._id, paginationOpts: { numItems: 20, cursor: null } });
  assert.ok(feed.page.some((m) => m.message.body === said), 'what Verify Owner wrote is gone');
};
