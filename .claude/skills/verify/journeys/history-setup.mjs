import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

/* KOB-57: the History page tells someone whose watcher has never said it is on what it does and how to turn it on,
   with a copy button, and hides that once the watcher reports. Labels say who answered them: a session labelled by
   their Claude is found by the kind and outcome filters and says "Labelled by your Claude".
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
    /* ---- never reported: what the watcher does, that it is opt-in, and the one command, with a copy button */
    await page.goto(url(state.routes.history));
    await settle();
    const setup = page.getByRole('region', { name: 'Bring in your Claude Code and Codex chats' });
    await setup.waitFor();
    await setup.getByText('Passwords and keys are taken out before anything leaves your computer').waitFor();
    await setup.getByText('It is off until you turn it on.').waitFor();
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
    await setup.getByText('Labelled by your Claude: each session gets').waitFor();
    assert.equal(
      (await setup.getByLabel('command that adds a TypeSafe key', { exact: true }).innerText()).trim(),
      'node ~/.atlas/atlas-history.mjs set-typesafe-key',
    );
    await fits();
    await shot(`history-setup${tag}`);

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
    await page.getByRole('list', { name: 'Sessions' }).waitFor();
    assert.equal(await setup.count(), 0, 'the setup stayed after the watcher reported');
    const labelling = page.getByText('Labelled by your Claude: each session gets');
    await labelling.waitFor();

    /* ---- the filters find what Claude labelled, and the session says who labelled it */
    // The system Select: open it, then pick the option by its label.
    for (const [name, option] of [['Kind', 'bug fix'], ['Outcome', 'shipped']]) {
      await page.getByRole('combobox', { name }).click();
      await page.getByRole('option', { name: option, exact: true }).click();
    }
    const row = page.getByRole('list', { name: 'Sessions' }).getByRole('link', { name: new RegExp(title) });
    await row.waitFor();
    await fits();
    await shot(`history-labelled-by-claude${tag}`);
    await row.click();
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
    await page.getByRole('list', { name: 'Sessions' }).waitFor();
    assert.equal(await labelling.count(), 0, 'the line on labels stayed with Jev checking them');
    assert.equal(await setup.count(), 0, 'the setup came back');
    const watcher = await rpc('query', 'history:watcher', {});
    assert.ok(watcher?.claude && watcher.jev, 'the watcher report was not saved');
    return { title };
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
  }
};
