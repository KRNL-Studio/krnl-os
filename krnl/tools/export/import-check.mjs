/*
 * Moving in, checked from outside (KOB-190). Run by import-test.sh against krnl-serve on the database the
 * export was imported into:
 *
 *   node krnl/tools/export/import-check.mjs --serve SERVE.json --file EXPORT.jsonl.gz --out DIR
 *
 * It reads the export file itself, not krnl-import's report, and asks the core for what the file holds:
 * - the workspace and the person the database belongs to,
 * - every issue of every project (in the project's list, with its title) and every comment on it,
 * - every top-level message of every channel, with its body.
 * Then it opens the pages the core serves (inbox, issues, an issue, every channel's chat) in a browser with
 * the desktop UI, waits for an imported row on each, and keeps a screenshot of each in DIR. Any console
 * error fails it, except a call to a function the core has not ported yet, which it lists.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const { chromium } = createRequire(new URL('../../../hub/package.json', import.meta.url))('playwright');

const arg = (flag) => {
  const i = process.argv.indexOf(flag);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`${flag} is needed`);
  return process.argv[i + 1];
};
const { url, token } = JSON.parse(readFileSync(arg('--serve'), 'utf8'));
const out = arg('--out');
const lines = gunzipSync(readFileSync(arg('--file')))
  .toString('utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const header = lines[0];
const rows = (table) => lines.filter((l) => l.kind === 'row' && l.table === table);
const me = rows('users').find((u) => u.doc.email === 'verify@atlas.test');

const failures = [];
const check = (ok, what) => {
  if (!ok) failures.push(what);
};
const seen = {};
const saw = (table) => (seen[table] = (seen[table] ?? 0) + 1);

async function rpc(kind, path, args) {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ calls: [{ kind, path, args }] }),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const [result] = (await res.json()).results;
  if (result.status !== 'success') throw new Error(`${path}: ${result.errorMessage}`);
  return result.value;
}
const holds = (value, text) => JSON.stringify(value).includes(text);

/* ---- through the API */
const workspace = header.workspace;
const self = await rpc('query', 'users:me', {});
check(holds(self, me.doc.email) && holds(self, me.doc.name), `users:me is ${me.doc.name}: ${JSON.stringify(self)}`);
const mine = await rpc('query', 'workspaces:mine', {});
check(holds(mine, workspace.id) && holds(mine, workspace.name), `workspaces:mine has ${workspace.name}`);
if (holds(mine, workspace.id)) saw('workspaces');

for (const project of rows('projects')) {
  const list = await rpc('query', 'issues:list', { projectId: project.id });
  for (const issue of rows('issues').filter((i) => i.doc.projectId === project.id)) {
    check(holds(list, issue.id), `issues:list for ${project.doc.key} has issue ${issue.doc.number}`);
    const got = await rpc('query', 'issues:get', { issueId: issue.id });
    check(holds(got, issue.doc.title), `issues:get ${project.doc.key}-${issue.doc.number} is "${issue.doc.title}"`);
    if (holds(list, issue.id) && holds(got, issue.doc.title)) saw('issues');
    const activity = await rpc('query', 'issues:activity', { issueId: issue.id, paginationOpts: { numItems: 200, cursor: null } });
    for (const a of rows('issueActivity').filter((a) => a.doc.issueId === issue.id)) {
      const ok = holds(activity, a.id);
      check(ok, `issues:activity for ${project.doc.key}-${issue.doc.number} has ${a.id}`);
      if (ok) saw('issueActivity');
    }
  }
}
for (const channel of rows('channels')) {
  const feed = await rpc('query', 'messages:list', { channelId: channel.id, paginationOpts: { numItems: 200, cursor: null } });
  for (const m of rows('messages').filter((m) => m.doc.channelId === channel.id && !m.doc.parentId)) {
    const ok = holds(feed, m.id) && holds(feed, JSON.stringify(m.doc.body).slice(1, -1));
    check(ok, `messages:list for #${channel.doc.name} has "${m.doc.body}"`);
    if (ok) saw('messages');
  }
  saw('channels');
}

console.log('table           in file  read back');
for (const t of ['workspaces', 'channels', 'messages', 'issues', 'issueActivity']) {
  const inFile = t === 'messages' ? rows(t).filter((m) => !m.doc.parentId).length : rows(t).length;
  console.log(`${t.padEnd(16)}${String(inFile).padStart(7)}${String(seen[t] ?? 0).padStart(11)}`);
  check((seen[t] ?? 0) === inFile, `${t}: ${seen[t] ?? 0} of ${inFile} read back`);
}

/* ---- in a browser, with the desktop UI */
const project = rows('projects')[0];
const issue = rows('issues').find((i) => i.doc.projectId === project.id);
const pages = [
  ['inbox', `/w/${workspace.id}/inbox`, workspace.name],
  ['issues', `/w/${workspace.id}/p/${project.id}/issues`, issue.doc.title],
  ['issue', `/w/${workspace.id}/p/${project.id}/issues/${issue.id}`, issue.doc.title],
];
for (const channel of rows('channels')) {
  const last = rows('messages').filter((m) => m.doc.channelId === channel.id && !m.doc.parentId).at(-1);
  if (!last) continue;
  const path = channel.doc.projectId ? `/w/${workspace.id}/p/${channel.doc.projectId}/chat/${channel.id}` : `/w/${workspace.id}/chat/${channel.id}`;
  pages.push([`chat-${channel.doc.name}`, path, last.doc.body.split('\n')[0].slice(0, 60)]);
}

const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('console', (m) => m.type() === 'error' && errors.push(`${page.url()}: ${m.text()}`));
  page.on('pageerror', (e) => errors.push(`${page.url()}: ${e.message}`));
  // The desktop UI takes the core's token from the address once and keeps it for the tab. Its boot
  // code is a chunk loaded after the page's load event, so wait until it has taken the token.
  await page.goto(`${url}${pages[0][1]}#krnl=${token}`);
  await page.waitForFunction(() => sessionStorage.getItem('krnl.local'), null, { timeout: 20_000 });
  for (const [name, path, text] of pages) {
    if (new URL(page.url()).pathname !== path) await page.goto(`${url}${path}`);
    const shown = await page
      .getByText(text, { exact: false })
      .first()
      .waitFor({ timeout: 20_000 })
      .then(() => true, () => false);
    const file = join(out, `shot-${name}.png`);
    await page.screenshot({ path: file });
    check(shown, `${name} (${path}) shows "${text}"`);
    console.log(`${shown ? 'shown' : 'MISSING'}  ${name}: "${text}"  ${file}`);
  }
} finally {
  await browser.close();
}
// A page asking for a function the core has not ported yet is the port's gap, not the import's: it is
// listed, by function, and every other console error fails the check.
const unported = new Set();
const other = errors.filter((e) => {
  const fn = /Could not find public function for '([\w:]+)'/.exec(e)?.[1];
  if (fn) unported.add(fn);
  return !fn;
});
if (unported.size) console.log(`functions the pages asked for that the core does not serve yet: ${[...unported].join(', ')}`);
if (other.length) console.log(`console errors:\n  ${other.join('\n  ')}`);
check(other.length === 0, `${other.length} console errors`);

if (failures.length) {
  console.log(`FAILED:\n  ${failures.join('\n  ')}`);
  process.exitCode = 1;
} else console.log(`the import check passed: ${Object.values(seen).reduce((a, b) => a + b, 0)} rows read back, ${pages.length} pages shown`);
