import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* Export, as a person takes it: Settings > Your data. Takes the workspace export and a personal one in a real
   browser, saves the ZIPs, unzips them, and checks the README, a page's Markdown, an issue, a channel month,
   the table files, an attachment and that no key is in any of it. Also cancels one, and reloads the tab
   half way through another and resumes it from the saved cursor.
   Run it with and without --phone. Files go to ATLAS_VERIFY_OUT (or the temp directory). */

// A 1 pixel PNG. Bytes after its end are ignored by a viewer, so each run can upload a file of its own.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const EXTRA_MESSAGES = 205;

const names = (zip) => execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n').filter(Boolean);
const read = (zip, file) => execFileSync('unzip', ['-p', zip, file], { maxBuffer: 256 * 1024 * 1024 });
const text = (zip, file) => read(zip, file).toString('utf8');

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const dir = fs.mkdtempSync(path.join(process.env.ATLAS_VERIFY_OUT ?? os.tmpdir(), 'export-zips-'));
  const phone = (page.viewportSize()?.width ?? 1280) < 500;
  const { workspaceId, docId, boardId, issueId, channelId } = state.ids;
  const PNG = Buffer.concat([PIXEL, randomBytes(8)]);
  const pages = { n: 0 };
  const feedCount = async () => {
    let n = 0;
    for (let cursor = null, done = false; !done; ) {
      const feed = await rpc('query', 'messages:list', { channelId, paginationOpts: { numItems: 100, cursor } });
      n += feed.page.length;
      cursor = feed.continueCursor;
      done = feed.isDone;
    }
    return n;
  };
  page.on('request', (r) => {
    if (r.url().includes('/api/rpc') && (r.postData() ?? '').includes('exports:page')) pages.n++;
  });

  /* ---- something of everything, through the API a person's actions use */
  const current = await rpc('query', 'docs:get', { docId });
  await rpc('action', 'docs:write', {
    docId,
    markdown: '# Launch plan\n\nThe launch is on Friday. EXPORTCHECK-DOC\n\n- venue\n- speakers\n',
    expectedRevision: current.doc.revision,
  });
  await rpc('mutation', 'issues:comment', { issueId, body: 'EXPORTCHECK-COMMENT' });
  const already = await feedCount();
  const keysBefore = (await rpc('query', 'keys:list', { workspaceId })).length;
  for (let i = 0; i < EXTRA_MESSAGES; i++) await rpc('mutation', 'messages:send', { channelId, body: `EXPORTCHECK-MESSAGE ${i}` });
  const key = await rpc('mutation', 'keys:create', { workspaceId, label: 'Verify device' });
  const upload = new URL(await rpc('mutation', 'boards:uploadUrl', { boardId }));
  const stored = await (await fetch(`${state.url}${upload.pathname}${upload.search}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: PNG })).json();
  const imageName = `${createHash('sha256').update(PNG).digest('hex')}.png`;
  await rpc('mutation', 'boards:addMedia', { boardId, name: imageName, storageId: stored.storageId });

  /* ---- Settings, Your data */
  await page.goto(url(`${state.routes.settings}/export`));
  await settle();
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Export workspace' }).waitFor();
  await main.getByRole('button', { name: 'Export my data' }).waitFor();
  await shot(`export-idle${phone ? '-phone' : ''}`);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok((await overflow()) <= 1, 'Your data scrolls sideways');

  // Hold the first read of a particular table until the screen has been checked.
  // Count tables, not requests, as one table can take several pages.
  let pause;
  await page.route('**/api/rpc', async (route) => {
    const read = route.request().postDataJSON().calls.find((c) => c.path === 'exports:page');
    if (read && pause) await pause(read.args.table);
    await route.continue();
  });
  const duringExport = async (number, check) => {
    const tables = new Set();
    const gate = Promise.withResolvers();
    pause = (table) => tables.add(table).size === number ? gate.promise : undefined;
    try {
      await main.getByRole('button', { name: 'Export workspace' }).click();
      await main.getByRole('progressbar', { name: 'Export progress' }).waitFor();
      await main.getByText(`Table ${number} of`).waitFor();
      await check();
    } finally {
      pause = undefined;
      gate.resolve();
    }
  };

  let saved = 0;
  const download = async (click) => {
    const [d] = await Promise.all([page.waitForEvent('download', { timeout: 120_000 }), click()]);
    // Each download keeps its own file, since they are all named by the day.
    const file = path.join(dir, `${++saved}-${d.suggestedFilename()}`);
    await d.saveAs(file);
    return file;
  };
  const staged = () =>
    page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open('krnl-os-export');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains('runs')) return resolve(0);
            const count = db.transaction('runs').objectStore('runs').count();
            count.onsuccess = () => resolve(count.result);
          };
        }),
    );

  /* ---- the whole workspace, never stopped */
  pages.n = 0;
  const full = await download(() => duringExport(3, async () => {
    await shot(`export-running${phone ? '-phone' : ''}`);
    assert.ok((await overflow()) <= 1, 'the running export scrolls sideways');
  }));
  const totalPages = pages.n;
  await main.getByText(/^Downloaded /).waitFor();
  await shot(`export-done${phone ? '-phone' : ''}`);
  assert.ok((await overflow()) <= 1, 'the finished export scrolls sideways');
  assert.equal(await staged(), 0, 'a finished export is still staged');
  const entries = names(full);
  assert.ok(totalPages > entries.filter((n) => n.startsWith('tables/')).length, `messages should take more than one page (${totalPages} pages)`);

  const readme = text(full, 'README.md');
  assert.match(readme, /^# Verify: workspace export/);
  assert.match(readme, /tables\/<table>\.json/);
  assert.match(readme, /## Fields that are never exported/);
  assert.match(readme, /- apiKeys: tokenHash, hint/);
  const doc = entries.find((n) => /^docs\/LAU\/launch-plan-[A-Za-z0-9]{8}\.md$/.test(n));
  assert.ok(doc, `no page file in ${entries.filter((n) => n.startsWith('docs/')).join(', ')}`);
  assert.match(text(full, doc), /^---\ntitle: "Launch plan"\n[\s\S]*---\n[\s\S]*EXPORTCHECK-DOC/);
  assert.match(text(full, doc), /- venue\n- speakers/);
  assert.match(text(full, 'issues/LAU-1.md'), /LAU-1 Write the launch checklist[\s\S]*EXPORTCHECK-COMMENT/);
  const month = entries.find((n) => /^channels\/LAU\/launch\/\d{4}-\d{2}\.md$/.test(n));
  assert.ok(month, 'no channel month');
  assert.match(text(full, month), /\*\*Verify Owner\*\* · /);
  assert.ok(text(full, month).includes(`EXPORTCHECK-MESSAGE ${EXTRA_MESSAGES - 1}`), 'the last message is not in the channel file');
  const everyMessage = JSON.parse(text(full, 'tables/messages.json'));
  assert.equal(new Set(everyMessage.map((m) => m._id)).size, everyMessage.length, 'a message came twice');
  assert.match(readme, new RegExp(`- messages: ${everyMessage.length}\\b`));
  const messages = everyMessage.filter((m) => m.channelId === channelId);
  assert.equal(messages.length, already + EXTRA_MESSAGES);
  // The read-back: the app's own feed agrees on how many messages there are.
  const seen = await feedCount();
  assert.equal(seen, messages.length, `the feed has ${seen} messages and the export ${messages.length}`);

  const image = entries.find((n) => n.startsWith('files/') && n.endsWith(`-${imageName}`));
  assert.ok(image, `no attachment in ${entries.filter((n) => n.startsWith('files/')).join(', ')}`);
  assert.ok(read(full, image).equals(PNG), 'the attachment is not the file that was uploaded');

  // No secret anywhere in it, and the key rows come without their hashes.
  const everything = entries.map((n) => text(full, n)).join('\n');
  assert.ok(!everything.includes(key.key), 'the device key itself is in the export');
  const keys = JSON.parse(text(full, 'tables/apiKeys.json'));
  assert.equal(keys.length, keysBefore + 1);
  assert.deepEqual(Object.keys(keys[0]).filter((k) => /hash|hint/i.test(k)), []);
  for (const left of ['mcpTokens', 'mcpCodes', 'pairings', 'siteConnections', 'ssoCodes']) assert.ok(!entries.includes(`tables/${left}.json`), `${left} is in the export`);

  /* ---- cancel one half way */
  await main.getByRole('button', { name: 'Done' }).click();
  await duringExport(3, () => main.getByRole('button', { name: 'Cancel', exact: true }).click());
  await main.getByRole('button', { name: 'Export workspace' }).waitFor();
  assert.equal(await staged(), 0, 'a cancelled export is still staged');

  /* ---- reload the tab half way, then resume */
  pages.n = 0;
  await duringExport(7, () => page.reload());
  await settle();
  await main.getByText(/^Stopped .+, after 6 of \d+ tables/).waitFor();
  await shot(`export-interrupted${phone ? '-phone' : ''}`);
  assert.ok((await overflow()) <= 1, 'the interrupted export scrolls sideways');
  assert.equal(await staged(), 1, 'nothing was kept across the reload');
  const before = pages.n;
  pages.n = 0;
  const resumed = await download(() => main.getByRole('button', { name: 'Resume', exact: true }).click());
  assert.ok(pages.n + before <= totalPages + 2, `pages were fetched again: ${before} before the reload and ${pages.n} after, against ${totalPages} in a whole run`);
  assert.ok(pages.n < totalPages, `the resumed run started over (${pages.n} of ${totalPages} pages)`);
  const same = names(resumed);
  assert.deepEqual([...same].sort(), [...entries].sort(), 'the resumed ZIP has other files');
  for (const n of entries) if (n !== 'README.md') assert.ok(read(full, n).equals(read(resumed, n)), `${n} differs after a resume`);

  /* ---- my data */
  await main.getByRole('button', { name: 'Done' }).click();
  const mine = await download(() => main.getByRole('button', { name: 'Export my data' }).click());
  await main.getByText(/^Downloaded krnl-os-my-data-/).waitFor();
  await shot(`export-mine-done${phone ? '-phone' : ''}`);
  const own = names(mine);
  assert.deepEqual(
    own.filter((n) => n.startsWith('tables/')).sort(),
    ['aboutChanges', 'aboutPages', 'boardComments', 'databaseComments', 'historyItems', 'historyMessages', 'historySessions', 'issueActivity', 'members', 'messages', 'users', 'workspaces'].map((t) => `tables/${t}.json`).sort(),
  );
  assert.match(text(mine, 'README.md'), /^# Verify Owner: your data/);
  const users = JSON.parse(text(mine, 'tables/users.json'));
  assert.equal(users.length, 1);
  assert.equal(users[0].name, 'Verify Owner');
  assert.ok(!('tokenIdentifier' in users[0]), 'the sign-in handle is in the personal export');
  const wrote = JSON.parse(text(mine, 'tables/messages.json'));
  assert.equal(wrote.length, everyMessage.length, 'their own messages: the owner wrote them all');
  assert.equal(new Set(wrote.map((m) => m.authorId)).size, 1);
  assert.ok(!own.some((n) => n.startsWith('docs/') || n.startsWith('files/')), 'a personal export holds pages or files');
};
