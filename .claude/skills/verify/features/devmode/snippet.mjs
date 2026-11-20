// The Dev mode page's install instructions: the hosted snippet with the site's id, and the Content-Security-Policy
// an app needs for dev mode. Checks the text, the copy buttons (what lands on the clipboard), and that nothing runs
// off the screen. Run with and without --phone (390 wide).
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

  // 1. The site's snippet: the hosted script with the site's id, until the package is published.
  const texts = await card.locator('code').allTextContents();
  const snippet = `<script src="${state.url}/devmode.js" data-site="${site}" async></script>`;
  check(JSON.stringify(texts) === JSON.stringify([snippet]), `the card shows ${JSON.stringify(texts)}, not the snippet`);
  check(/does nothing until someone opens dev mode/.test((await card.textContent()) ?? ''), 'the card does not say the snippet is inert');

  // 2. The policy: the five directives, with why, and which one every page needs.
  const directives = (await policy.locator('code').first().textContent())?.split('\n');
  check(
    JSON.stringify(directives) === JSON.stringify([`script-src ${state.url}`, `frame-src ${state.url}`, "connect-src 'self'", "style-src 'unsafe-inline'", 'img-src data:']),
    `the policy shows ${JSON.stringify(directives)}`,
  );
  check(/every page needs\s+script-src/.test((await policy.textContent()) ?? ''), 'the policy does not say every page needs script-src');
  await shot(touch ? 'devmode-install-phone' : 'devmode-install-desktop');
  await policy.scrollIntoViewIfNeeded();
  await shot(touch ? 'devmode-install-policy-phone' : 'devmode-install-policy-desktop');

  // 3. The copy buttons put exactly what is shown on the clipboard.
  const press = (loc) => (touch ? loc.tap() : loc.click());
  await press(card.getByRole('button', { name: 'Copy the snippet' }));
  const got = await tab.evaluate(() => navigator.clipboard.readText()).catch((e) => `unreadable: ${e}`);
  check(got === snippet, `Copy the snippet put ${JSON.stringify(got)} on the clipboard`);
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
