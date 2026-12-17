#!/usr/bin/env node
/* For the rehearsal only (rehearse.sh): the moved workspace in a browser, signed in to a hosted core the way a
   person signs in after the move. The core runs in token mode here (WorkOS in production), with the owner's
   rows rebound to the token's sign-in, as `cutover.sh rebind` does with the owner's WorkOS id.

     node krnl/tools/cutover/rehearse-core.mjs --url URL --token-file FILE --export FILE --out DIR

   It signs in at /auth/sign-in, opens the inbox, a project's issues, an issue and a channel's chat, waits for
   the moved row on each, and keeps a screenshot of each at 1440 wide in light and dark and at 390 wide. Any
   console error fails it. */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { readExport } from './check.mjs';
import { checkMove } from './hosted-move.mjs';

const { chromium } = createRequire(new URL('../../../hub/package.json', import.meta.url))('playwright');

const arg = (flag) => {
  const i = process.argv.indexOf(flag);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`${flag} is needed`);
  return process.argv[i + 1];
};
const url = arg('--url').replace(/\/$/, '');
const token = fs.readFileSync(arg('--token-file'), 'utf8').trim();
const out = arg('--out');
fs.mkdirSync(out, { recursive: true });
const archive = arg('--export');
const { lines } = readExport(archive);
if (process.argv.includes('--fixture')) {
  if ((fs.statSync(archive).mode & 0o777) !== 0o600) throw new Error('export must be private');
  await checkMove(url, token, arg('--fixture'), lines, path.dirname(archive));
}
const rows = (table) => lines.filter((l) => l.kind === 'row' && l.table === table);
const workspace = rows('workspaces')[0];
const project = rows('projects')[0];
const issue = rows('issues').find((i) => i.doc.projectId === project.id && !i.doc.archivedAt);
const pages = [
  ['inbox', `/w/${workspace.id}/inbox`, workspace.doc.name],
  ['issues', `/w/${workspace.id}/p/${project.id}/issues`, issue.doc.title],
  ['issue', `/w/${workspace.id}/p/${project.id}/issues/${issue.id}`, issue.doc.title],
];
const channel = rows('channels').find((c) => rows('messages').some((m) => m.doc.channelId === c.id && !m.doc.parentId && !m.doc.deletedAt));
if (channel) {
  const last = rows('messages').filter((m) => m.doc.channelId === channel.id && !m.doc.parentId && !m.doc.deletedAt).at(-1);
  const where = channel.doc.projectId ? `/w/${workspace.id}/p/${channel.doc.projectId}/chat/${channel.id}` : `/w/${workspace.id}/chat/${channel.id}`;
  pages.push(['chat', where, last.doc.body.split('\n')[0].slice(0, 60)]);
}

const looks = [
  ['1440-light', { viewport: { width: 1440, height: 900 }, colorScheme: 'light' }],
  ['1440-dark', { viewport: { width: 1440, height: 900 }, colorScheme: 'dark' }],
  ['390-light', { viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, hasTouch: true }],
];
const failures = [];
const errors = [];
const browser = await chromium.launch();
try {
  for (const [look, options] of looks) {
    const context = await browser.newContext(options);
    const page = await context.newPage();
    page.on('console', (m) => m.type() === 'error' && errors.push(`${look} ${page.url()}: ${m.text()}`));
    page.on('pageerror', (e) => errors.push(`${look} ${page.url()}: ${e.message}`));
    await page.goto(`${url}/auth/sign-in`);
    await page.locator('#token').fill(token);
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/auth/')), page.locator('#token').press('Enter')]);
    // The export does not carry when a person agreed to the Terms (docs/cutover.md, What each person has to redo),
    // so the first sign-in after the move asks again. Agree, as the person would, and keep the screen.
    const agree = page.getByRole('button', { name: 'I agree' });
    if (await agree.waitFor({ timeout: 10_000 }).then(() => true, () => false)) {
      await page.screenshot({ path: path.join(out, `core-terms-${look}.png`) });
      await agree.click();
      await agree.waitFor({ state: 'detached' });
      console.log(`asked    ${look}: the Terms, agreed again as a person would`);
    }
    for (const [name, where, text] of pages) {
      await page.goto(`${url}${where}`);
      const shown = await page
        .getByText(text, { exact: false })
        .first()
        .waitFor({ timeout: 30_000 })
        .then(() => true, () => false);
      const file = path.join(out, `core-${name}-${look}.png`);
      await page.screenshot({ path: file });
      if (!shown) failures.push(`${look} ${name} (${where}) does not show "${text}"`);
      console.log(`${shown ? 'shown  ' : 'MISSING'}  ${look} ${name}: "${text}"  ${file}`);
    }
    await context.close();
  }
} finally {
  await browser.close();
}
if (errors.length) failures.push(`console errors:\n  ${errors.join('\n  ')}`);
if (failures.length) {
  console.error(`FAILED\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('the moved workspace reads back in the browser, signed in as its owner');
