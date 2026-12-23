/* Leaving takes a person off the online list at once (KOB-157). The owner watches the project's People list while
   Bea, let in with a room code, has the app open in two tabs:
   1. One tab closes: she stays online, because the other is still there.
   2. The last tab closes: she is gone within two seconds.
   3. She comes back, and that tab loads another site: gone within two seconds again.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/presence-leave.mjs
   (and --phone). */
export default async ({ page, url, state, rpc, shot, person }) => {
  const { workspaceId } = state.ids;
  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
  const bea = await person('bea');
  await bea.rpc('mutation', 'rooms:enter', { code: display });

  const members = url(`${state.routes.project}/settings/members`);
  const connected = page.waitForEvent('websocket', (s) => s.url().includes('/realtime/'));
  await page.goto(members);
  const socket = await connected;
  const notice = (event) => socket.waitForEvent('framereceived', {
    predicate: ({ payload }) => String(payload).includes(event),
    timeout: 15_000,
  });
  const row = page.getByRole('grid', { name: 'People' }).getByRole('row').filter({ hasText: 'Bea' });
  const status = (text) => row.getByText(text, { exact: false });
  await status('Offline').waitFor({ timeout: 15_000 });
  const online = () => status('Online now').waitFor({ timeout: 15_000 });
  const offline = () => status('Offline').waitFor({ timeout: 2_000 });

  // Wait for both tabs to announce themselves before testing either departure.
  const arrive = async (tab) => {
    const here = notice('here');
    await tab.goto(members);
    await here;
    await online();
  };
  await arrive(bea.page);
  const second = await bea.page.context().newPage();
  await arrive(second);
  await shot('presence-leave-both');

  /* ---- one of two tabs closes */
  await Promise.all([notice('bye'), second.close()]);
  await online();

  /* ---- the last tab closes */
  const last = await bea.page.context().newPage();
  await arrive(last);
  await Promise.all([notice('bye'), bea.page.goto('about:blank')]);
  await online();
  await last.close();
  await offline();
  await shot('presence-leave-gone');

  /* ---- back again, then another site in the same tab */
  await arrive(bea.page);
  await bea.page.goto('about:blank');
  await offline();
};
