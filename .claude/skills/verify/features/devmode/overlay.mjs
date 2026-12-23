// Dev mode on KRNL OS itself, as it runs on os.krnl.studio: this instance is its own site, and the
// snippet is added to its pages. Checks that a bare C reaches KRNL OS's New issue while dev mode is
// open (KOB-19), that pin mode ends after a pin and after Escape (KOB-2), and that a pin gets a real
// title and its site's default priority (KOB-25). Run with and without --phone.
import path from 'node:path';
import { siteFor } from './journey.mjs';

const OUT = process.env.DEVMODE_OUT ?? path.join(process.cwd(), '.verify/evidence/devmode');

export default async ({ page: tab, state, url, settle, shot, rpc }) => {
  const { workspaceId, projectId } = state.ids;
  const touch = await tab.evaluate(() => matchMedia('(pointer: coarse)').matches);
  const press = (loc, opts) => (touch ? loc.tap(opts) : loc.click(opts));
  const origin = state.url;
  const site = await siteFor(rpc, projectId, 'KRNL OS', origin);
  // A site that files High (2) pins, to see the priority arrive.
  await rpc('mutation', 'devmode:saveSite', { projectId, siteId: site, name: 'KRNL OS', origins: [origin], priority: 2 });
  const bar = () => tab.getByRole('toolbar', { name: 'KRNL OS dev mode' });
  const pencil = () => bar().getByRole('button', { name: 'Pin an element' });
  const fails = [];
  const check = (ok, what) => {
    if (!ok) fails.push(what);
  };
  const pinMode = async () => (await pencil().getAttribute('aria-pressed')) === 'true';
  const dialog = tab.getByRole('dialog');

  // 1. Open the issues page with dev mode, as the snippet would have it, and connect.
  await tab.goto(`${url(state.routes.issues)}#krnl`);
  await settle();
  await tab.evaluate(({ base, id }) => {
    const s = document.createElement('script');
    s.src = `${base}/devmode.js`;
    s.dataset.site = id;
    s.async = true;
    document.head.appendChild(s);
  }, { base: origin, id: site });
  const connect = tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' });
  await connect.waitFor({ timeout: 20_000 });
  const [popup] = await Promise.all([tab.waitForEvent('popup'), press(connect)]);
  await popup.getByRole('button', { name: 'Connect', exact: true }).click();
  await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 20_000 });
  await tab.getByRole('button', { name: 'New issue' }).first().waitFor();

  // 2. A bare C is KRNL OS's: it opens New issue, and dev mode does not start pinning.
  await tab.mouse.click(Math.round((tab.viewportSize()?.width ?? 800) / 2), 600);
  await tab.keyboard.press('c');
  await dialog.waitFor({ timeout: 10_000 });
  check(/New issue/.test((await dialog.textContent()) ?? ''), 'the dialog C opened is not New issue');
  check(!(await pinMode()), 'a bare C started pin mode');
  await shot('devmode-overlay-1-c-new-issue');
  await tab.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  check(!(await bar().getByText(/^Pin mode on/).isVisible()), 'the bar says pin mode is on after a bare C');

  // 3. Pin mode on: the bar says so; a click on New issue is pinned, not the app's.
  if (touch) await press(pencil());
  else await tab.keyboard.press('Alt+Shift+P');
  check(await pinMode(), 'pin mode did not start');
  await bar().getByText(/^Pin mode on/).waitFor();
  await shot('devmode-overlay-2-pin-mode-on');
  const newIssue = tab.getByRole('button', { name: 'New issue' }).first();
  await press(newIssue);
  const note = tab.getByRole('textbox', { name: 'What is wrong here?' });
  const title = tab.getByRole('textbox', { name: 'Title' });
  await note.waitFor();
  check(!(await dialog.isVisible()), 'a click made in pin mode reached the app');
  // 4. The title field shows what an empty title becomes: the note's first sentence.
  await note.fill('New issue should open with the cursor in the title. It starts on the status now.');
  check((await title.getAttribute('placeholder')) === 'New issue should open with the cursor in the title', `title placeholder: ${await title.getAttribute('placeholder')}`);
  await shot('devmode-overlay-3-note-box');
  await note.press('Enter');
  const toast = tab.getByRole('status').filter({ hasText: /LAU-\d+ added/ });
  await toast.waitFor({ timeout: 30_000 });
  const issueId = (await toast.locator('a').getAttribute('href')).split('/').pop();
  // 5. Pin mode ended with the pin: the next click is the app's.
  check(!(await pinMode()), 'pin mode stayed on after the pin');
  check(!(await bar().getByText(/^Pin mode on/).isVisible()), 'the bar still says pin mode is on after the pin');
  await press(newIssue);
  await dialog.waitFor({ timeout: 10_000 });
  check(!(await note.isVisible()), 'the click after a pin started another pin');
  await shot('devmode-overlay-4-after-pin');
  await tab.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  if (!touch) {
    // The sidebar link from KOB-2: one click goes there.
    await tab.getByRole('link', { name: 'Your AIs', exact: true }).first().click();
    await tab.waitForURL(/\/agents$/);
    // Back through the app's own history: a reload would drop the snippet this journey added by hand.
    await tab.goBack();
    await tab.waitForURL(/\/issues/);
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 20_000 });
  }

  // 6. The issue: title from the first sentence, the whole note in the description, the site's priority.
  const filed = await rpc('query', 'issues:get', { issueId });
  check(filed.issue.title === 'New issue should open with the cursor in the title', `title: ${filed.issue.title}`);
  check(filed.issue.description.includes('New issue should open with the cursor in the title. It starts on the status now.'), 'the whole note is not in the description');
  check(filed.issue.priority === 2, `priority ${filed.issue.priority}`);
  check(filed.issue.labels.includes('pin'), 'no pin label');

  // 7. A written title wins; Escape in the note ends pin mode.
  if (touch) await press(pencil());
  else await tab.keyboard.press('Alt+Shift+P');
  await press(newIssue);
  await note.waitFor();
  await title.fill('Title field is hard to find');
  await note.fill('Short note');
  await note.press('Enter');
  // The first pin's toast stays up for a few seconds: wait for the one that names the new issue.
  await tab.waitForFunction((previous) => {
    const link = document.querySelector('krnl-devmode')?.shadowRoot?.querySelector('.toast a');
    return !!link && !link.getAttribute('href').endsWith(previous);
  }, issueId, { timeout: 30_000 });
  const second = (await tab.getByRole('status').filter({ hasText: /LAU-\d+ added/ }).locator('a').getAttribute('href')).split('/').pop();
  const written = await rpc('query', 'issues:get', { issueId: second });
  check(written.issue.title === 'Title field is hard to find', `written title: ${written.issue.title}`);
  check(written.issue.description.includes('Short note'), 'the note is not in the description');
  if (touch) await press(pencil());
  else await tab.keyboard.press('Alt+Shift+P');
  await press(newIssue);
  await note.waitFor();
  await note.fill('Not sending this');
  await note.press('Escape');
  check(!(await note.isVisible()), 'Escape did not close the pin box');
  check(!(await pinMode()), 'Escape in the pin box left pin mode on');

  // 8. The site's priority is a setting on the Dev mode page, editable by someone who manages sites.
  await tab.goto(url(`/w/${workspaceId}/p/${projectId}/devmode`));
  await settle();
  const card = tab.getByRole('region', { name: 'KRNL OS' });
  await card.waitFor({ timeout: 15_000 });
  check(/high priority/.test((await card.textContent()) ?? ''), `the site card does not say its priority: ${await card.textContent()}`);
  await shot('devmode-overlay-5-site-priority');
  await card.getByRole('button', { name: 'Edit' }).click();
  await press(tab.getByRole('button', { name: /^Priority: High/ }));
  await tab.getByRole('menuitem', { name: 'Urgent' }).click();
  await shot('devmode-overlay-6-site-form');
  await tab.getByRole('button', { name: 'Save', exact: true }).click();
  await tab.getByRole('region', { name: 'KRNL OS' }).getByText(/urgent priority/).waitFor({ timeout: 10_000 });
  const saved = (await rpc('query', 'devmode:sites', { projectId })).sites.find((s) => s._id === site);
  check(saved?.priority === 1, `saved priority ${saved?.priority}`);
  // Back to none: a site that never set one files with none.
  await tab.getByRole('region', { name: 'KRNL OS' }).getByRole('button', { name: 'Edit' }).click();
  await press(tab.getByRole('button', { name: /^Priority: Urgent/ }));
  await tab.getByRole('menuitem', { name: 'No priority' }).click();
  await tab.getByRole('button', { name: 'Save', exact: true }).click();
  // The form gives way to the card again once the save lands; it no longer names a priority.
  const after = tab.getByRole('region', { name: 'KRNL OS' });
  await after.waitFor({ timeout: 10_000 });
  check(!/priority/.test((await after.textContent()) ?? ''), `the card still names a priority: ${await after.textContent()}`);
  const cleared = (await rpc('query', 'devmode:sites', { projectId })).sites.find((s) => s._id === site);
  check(cleared?.priority === undefined, `cleared priority ${cleared?.priority}`);
  await tab.screenshot({ path: path.join(OUT, `devmode-overlay-7-cleared${touch ? '-phone' : ''}.png`) });
  if (fails.length) throw new Error(fails.join(' | '));
};
