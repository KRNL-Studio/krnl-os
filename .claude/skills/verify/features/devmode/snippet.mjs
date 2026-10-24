// The Dev mode page's install instructions: the loader both ways (an import, and the prebuilt script) with
// the site's id in each, and the Content-Security-Policy an app needs while dev mode is open. Checks the
// text, the copy buttons (what lands on the clipboard), and that nothing runs off the screen. Run with
// and without --phone (390 wide).
import fs from 'node:fs';
import path from 'node:path';
import { siteFor } from './journey.mjs';

const APP = 'http://localhost:47311';
const OUT = process.env.DEVMODE_OUT ?? path.join(process.cwd(), '.verify/evidence/devmode');

export default async ({ page: tab, state, url, settle, shot, rpc }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const { workspaceId, projectId } = state.ids;
  const touch = await tab.evaluate(() => matchMedia('(pointer: coarse)').matches);
  const site = await siteFor(rpc, projectId, 'Test app', APP);
  const fails = [];
  const check = (ok, what) => {
    if (!ok) fails.push(what);
  };
  await tab.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: state.url }).catch(() => {});
  await tab.goto(url(`/w/${workspaceId}/p/${projectId}/devmode`));
  await settle();
  const card = tab.getByRole('region', { name: 'Test app' });
  await card.waitFor({ timeout: 15_000 });
  const policy = tab.getByRole('region', { name: 'Content-Security-Policy' });
  await policy.waitFor({ timeout: 15_000 });

  // 1. The site's install instructions: the command, the import, the copy step and the script tag.
  const texts = await card.locator('code').allTextContents();
  const want = [
    'npm install @krnl/devmode',
    `import { startDevmode } from '@krnl/devmode/loader';\n\nstartDevmode({ site: '${site}' });`,
    'cp node_modules/@krnl/devmode/dist/devmode-loader.js public/',
    `<script src="/devmode-loader.js" data-site="${site}"></script>`,
  ];
  for (const w of want) check(texts.includes(w), `the card does not show: ${w.split('\n')[0]} (shows ${JSON.stringify(texts)})`);
  const cardText = (await card.textContent()) ?? '';
  check(!/\/devmode\.js|async/.test(cardText), 'the card still shows the old hosted script');
  check(/does nothing until someone opens dev mode/.test(cardText), 'the card does not say the loader is inert');

  // 2. The policy: the five directives, with why, and what it needs when closed.
  const directives = (await policy.locator('code').first().textContent())?.split('\n');
  check(
    JSON.stringify(directives) === JSON.stringify([`script-src ${state.url}`, `frame-src ${state.url}`, "connect-src 'self'", "style-src 'unsafe-inline'", 'img-src data:']),
    `the policy shows ${JSON.stringify(directives)}`,
  );
  check(/needs nothing from/.test((await policy.textContent()) ?? ''), 'the policy does not say a closed dev mode needs nothing');
  await shot(touch ? 'devmode-install-phone' : 'devmode-install-desktop');
  await policy.scrollIntoViewIfNeeded();
  await shot(touch ? 'devmode-install-policy-phone' : 'devmode-install-policy-desktop');

  // 3. The copy buttons put exactly what is shown on the clipboard.
  const press = (loc) => (touch ? loc.tap() : loc.click());
  for (const [name, text] of [['the script tag', want[3]], ['the import', want[1]]]) {
    await press(card.getByRole('button', { name: `Copy ${name}` }));
    const got = await tab.evaluate(() => navigator.clipboard.readText()).catch((e) => `unreadable: ${e}`);
    check(got === text, `Copy ${name} put ${JSON.stringify(got)} on the clipboard`);
  }
  await press(policy.getByRole('button', { name: 'Copy the directives' }));
  const copied = await tab.evaluate(() => navigator.clipboard.readText()).catch((e) => `unreadable: ${e}`);
  check(copied === directives?.join('\n'), `Copy the directives put ${JSON.stringify(copied)} on the clipboard`);

  // 4. Nothing runs off the screen or scrolls sideways.
  check(await tab.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'the page scrolls sideways');
  const vp = tab.viewportSize();
  for (const [what, loc] of [['the card', card], ['the policy', policy]]) {
    const b = await loc.boundingBox();
    check(b && b.x >= 0 && b.x + b.width <= vp.width + 0.5, `${what} is off the screen: ${JSON.stringify(b)}`);
  }
  for (const code of await tab.locator('code').all()) {
    const b = await code.boundingBox();
    if (b) check(b.x + b.width <= vp.width + 0.5, `a code block runs off the screen: ${JSON.stringify(b)}`);
  }
  if (fails.length) throw new Error(fails.join(' | '));
};
