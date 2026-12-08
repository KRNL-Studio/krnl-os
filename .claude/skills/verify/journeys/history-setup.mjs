import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

/* KOB-57: Import > Claude Code tells someone how to turn the history watcher on, with a copy button, and says once
   the watcher has reported. The page itself shows no shell commands (docs/design/kernel-ui-spec.md 7, History).
   Labels say who answered them: a session labelled by their Claude is found by the Kind and Outcome filters and
   says "Labelled by your Claude".
   A disposable device key stands in for the watcher and the labeller (no CLI or model runs); it is revoked at the end.
   Run it with and without --phone. */

const skill = path.resolve(import.meta.dirname, '..');
const hub = path.resolve(skill, '../../../hub');
const hubRequire = createRequire(path.join(hub, 'package.json'));

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(state.url).hostname));
  const phone = (page.viewportSize()?.width ?? 1280) < 768;
  const tag = phone ? '-phone' : '';
  const { workspaceId } = state.ids;
  const stamp = Date.now().toString(36);
  const fits = async () =>
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),
      false,
      'page overflows the viewport',
    );

  // Start as someone who never turned the watcher on: forget an earlier run's report, on the loopback test database only.
  const me = await rpc('query', 'users:me', {});
  const database = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  assert.ok(
    ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(database).hostname),
    'verification requires a loopback database',
  );
  const sql = hubRequire('postgres')(database, { max: 1, onnotice: () => {} });
  await sql`update ${sql(state.schema)}.documents set doc = doc - 'historyWatch' where id = ${me._id}`;
  await sql.end();

  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: `History setup ${stamp}` });
  const device = async (body) => {
    const response = await fetch(url('/api/history'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'authorization': `Bearer ${credential.key}` },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    assert.ok(
      response.ok && !data.error,
      `history ${body.op ?? 'ingest'} failed: ${data.error?.message ?? response.status}`,
    );
    return data.result;
  };

  try {
    /* ---- never reported: one line and Import, and the watcher's command with a copy button in Import > Claude Code */
    await page.goto(url(state.routes.history));
    await settle();
    const agree = page.getByRole('button', { name: 'I agree' });
    if (await agree.isVisible().catch(() => false)) {
      await agree.click();
      await settle();
    }
    const openSetup = async () => {
      const empty = page.getByRole('button', { name: 'Import history' });
      if (await empty.isVisible().catch(() => false)) await empty.click();
      else {
        await page.getByRole('button', { name: 'Import', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Claude Code' }).click();
      }
      await page.getByRole('radio', { name: 'Claude Code' }).click();
      return page.getByRole('group', { name: 'Bring in your Claude Code and Codex chats' });
    };
    assert.equal(await page.getByText('~/.atlas').count(), 0, 'the page shows a shell command');
    let setup = await openSetup();
    await setup.getByText('passwords and keys taken out first').waitFor();
    assert.equal(
      (await setup.getByLabel('command that turns the history watcher on', { exact: true }).innerText()).trim(),
      'sh ~/.atlas/install.sh history',
    );
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(state.url).origin });
    await setup.getByRole('button', { name: 'Copy command that turns the history watcher on' }).click();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      'sh ~/.atlas/install.sh history',
      'the copy button did not copy the command',
    );
    assert.equal(
      (await setup.getByLabel('command that adds a TypeSafe key', { exact: true }).innerText()).trim(),
      'node ~/.atlas/atlas-history.mjs set-typesafe-key',
    );
    assert.equal(await setup.getByText('The watcher is on').count(), 0, 'says the watcher is on before it reported');
    await fits();
    await shot(`history-setup${tag}`);
    await page.keyboard.press('Escape');

    /* ---- the watcher reports, with no TypeSafe key: the setup goes, the line on labels stays */
    const title = `Invoice rounding ${stamp}`;
    await device({
      sessions: [
        {
          source: 'claude',
          id: `verify-${stamp}`,
          title,
          cwd: '/home/dev/billing',
          startedAt: Date.now() - 60_000,
          from: 0,
          messages: [
            { role: 'user', text: 'The invoice export drops the tax line', at: Date.now() - 60_000 },
            { role: 'assistant', text: 'Rounding happened before tax. Fixed and shipped.', at: Date.now() - 50_000 },
          ],
        },
      ],
    });
    // What the labeller sends when there is no Jev: Claude's kind and outcome.
    await device({
      op: 'written',
      written: [
        {
          source: 'claude',
          id: `verify-${stamp}`,
          count: 2,
          summary: `Fixed invoice rounding ${stamp}.`,
          topic: 'Invoice Export',
          kind: 'bug fix',
          outcome: 'shipped',
          items: [],
        },
      ],
    });
    await device({ op: 'watching', claude: true, jev: false });
    // A reload, so the check does not wait on when the live update lands.
    await page.reload();
    await settle();
    await page.getByRole('grid', { name: 'Sessions' }).waitFor();
    setup = await openSetup();
    await setup.getByText('The watcher is on. Your Claude labels each session.').waitFor();
    await setup.getByLabel('command that adds a TypeSafe key', { exact: true }).waitFor();
    await page.keyboard.press('Escape');

    /* ---- the filters find what Claude labelled, and the session says who labelled it */
    // Filter: pick the field, then its value; each adds a chip.
    for (const [name, option] of [['Kind', 'bug fix'], ['Outcome', 'shipped']]) {
      await page.locator('[data-slot=filter-button]').click();
      await page.getByRole('option', { name, exact: true }).click();
      await page.getByRole('option', { name: option, exact: true }).click();
      // A facet takes one value, so choosing it closes Filter.
      await page.getByRole('option').first().waitFor({ state: 'detached' });
    }
    const row = page.getByRole('grid', { name: 'Sessions' }).getByRole('row', { name: new RegExp(title) });
    await row.waitFor();
    await fits();
    await shot(`history-labelled-by-claude${tag}`);
    await row.getByRole('link').first().click();
    await page.getByText('Labelled by your Claude', { exact: true }).waitFor();
    await page.getByText(`Fixed invoice rounding ${stamp}.`).waitFor();
    await fits();
    await shot(`history-session-claude${tag}`);
    const listed = await rpc('query', 'history:list', {
      paginationOpts: { numItems: 50, cursor: null },
      kind: 'bug fix',
      outcome: 'shipped',
    });
    assert.equal(listed.page.find((s) => s.title === title)?.labelledBy, 'claude');

    /* ---- with a key, Jev's answers win and the session says so; the line on labels goes */
    await device({
      op: 'judged',
      judged: [
        {
          source: 'claude',
          id: `verify-${stamp}`,
          kind: 'bug fix',
          outcome: 'shipped',
          topic: 'Invoice Export',
          conf: { kind: 0.9, outcome: 0.9, topic: 0.9 },
          items: [],
        },
      ],
    });
    await device({ op: 'watching', claude: true, jev: true });
    await page.reload();
    await settle();
    await page.getByText('Checked by Jev', { exact: true }).waitFor();
    await fits();
    await shot(`history-session-jev${tag}`);
    await page.goto(url(state.routes.history));
    await settle();
    await page.getByRole('grid', { name: 'Sessions' }).waitFor();
    setup = await openSetup();
    await setup.getByText('The watcher is on. Jev checks each session’s labels.').waitFor();
    assert.equal(await setup.getByLabel('command that adds a TypeSafe key', { exact: true }).count(), 0, 'the key command stayed with Jev checking');
    const watcher = await rpc('query', 'history:watcher', {});
    assert.ok(watcher?.claude && watcher.jev, 'the watcher report was not saved');
    return { title };
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
  }
};
