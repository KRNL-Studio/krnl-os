import assert from 'node:assert/strict';

/* Leaving takes a person off the online list at once (KOB-157). The owner watches Chat's online group while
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

  await page.goto(url(state.routes.chat));
  const online = async () => (await page.locator('[role="group"][aria-label$=" online"]').first().getAttribute('title', { timeout: 500 }).catch(() => '')) ?? '';
  const until = async (want, what, ms) => {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (want(await online())) return Date.now() - start;
      await page.waitForTimeout(50);
    }
    throw new Error(`${what}: the owner's list says "${await online()}" after ${ms} ms`);
  };
  const present = (title) => title.includes('Bea');

  const second = await bea.page.context().newPage();
  await bea.page.goto(url(state.routes.chat));
  await second.goto(url(state.routes.chat));
  await until(present, 'Bea never came online', 15_000);
  await shot('presence-leave-both');

  /* ---- one of two tabs closes */
  await second.close();
  await page.waitForTimeout(3_000);
  assert.ok(present(await online()), 'Bea went offline with a tab still open');

  /* ---- the last tab closes */
  const last = await bea.page.context().newPage();
  await last.goto(url(state.routes.chat));
  await bea.page.goto('about:blank');
  await page.waitForTimeout(1_000);
  assert.ok(present(await online()), 'Bea went offline with a tab still open');
  await last.close();
  const closed = await until((t) => !present(t), 'closing the last tab left Bea online', 2_000);
  await shot('presence-leave-gone');

  /* ---- back again, then another site in the same tab */
  await bea.page.goto(url(state.routes.chat));
  await until(present, 'Bea did not come back', 15_000);
  await bea.page.goto('about:blank');
  const away = await until((t) => !present(t), 'loading another site left Bea online', 2_000);
  console.log(JSON.stringify({ closedMs: closed, awayMs: away }));
};
