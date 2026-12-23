// Run by the ignored staying_browser test through the verify skill: a person who was signed in opens their
// workspace again after each thing that used to sign them out.
import assert from 'node:assert/strict';
import { proxy } from './cloud-people.mjs';

const tenant = 'https://alpha.krnlcloud.test';

export default async function journey({ page, shot }) {
  const tunnel = await proxy();
  const viewport = page.viewportSize();
  const phone = viewport.width === 390;
  const context = await page.context().browser().newContext({
    proxy: { server: `http://127.0.0.1:${tunnel.address().port}` },
    ignoreHTTPSErrors: true,
    viewport,
    isMobile: phone,
    hasTouch: phone,
  });
  const picture = (name, tab) => shot(`staying-${name}-${phone ? 'phone' : 'desktop'}`, tab);
  try {
    const tab = await context.newPage();
    const errors = [];
    tab.on('pageerror', (e) => errors.push(e.message));
    const button = (name) => tab.getByRole('button', { name, exact: true });
    const email = tab.getByLabel('Email');
    const signIn = async () => {
      await email.fill('alice@example.test');
      await button('Sign in').click();
    };

    // The first time, from the workspace's own front page. Nobody is signed in anywhere.
    await tab.goto(tenant + '/');
    await tab.getByText('Sign in with KRNL Cloud', { exact: true }).click();
    await signIn();
    await tab.waitForURL(tenant + '/w/*/today');
    await tab.getByText('Bring your AIs').waitFor();
    const people = tab.url().split('/').slice(0, 5).join('/') + '/settings/members?from=mail';
    const inside = tab.getByText(/1 of 2 seats/);
    await tab.goto(people);
    await inside.waitFor();
    await picture('1-in', tab);

    // The workspace restarts while the page loads. It waits, and opens by itself.
    await tab.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
    const refused = tab.waitForResponse((r) => r.url().endsWith('/api/auth/token') && r.status() === 502);
    await tab.reload();
    await refused;
    await tab.waitForResponse((r) => r.url().endsWith('/api/auth/token') && r.status() === 502);
    await picture('2-restarting', tab);
    assert.equal(tab.url(), people);
    assert.equal(await email.or(tab.getByRole('link', { name: /sign in/i })).or(button('Sign in')).count(), 0);
    await tab.unroute('**/api/**');
    await inside.waitFor();
    assert.equal(tab.url(), people);
    await picture('3-back', tab);

    // The page asks for its token once, before the app's code has come.
    let asks = 0;
    const token = (r) => r.url().endsWith('/api/auth/token');
    const count = (r) => (asks += token(r) ? 1 : 0);
    const answered = tab.waitForResponse(token);
    const code = /\/assets\/(?!theme-init)[^?]*\.js$/;
    tab.on('request', count);
    await tab.route(code, async (route) => {
      await answered;
      await route.continue();
    });
    await tab.reload();
    await inside.waitFor();
    assert.equal(asks, 1);
    tab.off('request', count);
    await tab.unroute(code);

    // The workspace has forgotten this browser, KRNL Cloud has not. Nothing is asked. The stand-in for WorkOS
    // renews a sign-in once for each time it is asked to authorise.
    await fetch(`http://${process.env.TEST_AUTH}/authorize/user_alice?state=again&code_challenge=again`);
    await context.clearCookies({ domain: 'alpha.krnlcloud.test' });
    await tab.goto(people);
    await tab.waitForURL(people);
    await inside.waitFor();
    await picture('4-forgotten', tab);

    // Both have. Signing in comes back to the same page.
    await context.clearCookies();
    await tab.goto(people);
    await signIn();
    await tab.waitForURL(people);
    await inside.waitFor();
    await picture('5-signed-in-again', tab);

    // Two tabs. The session ends, and their ten-minute tokens run out, so both say so. Signing in at one opens the
    // other again.
    await context.clock.install();
    await tab.reload();
    await inside.waitFor();
    const other = await context.newPage();
    other.on('pageerror', (e) => errors.push(e.message));
    await other.goto(people);
    await other.getByText(/1 of 2 seats/).waitFor();
    await tab.evaluate(() => fetch('/api/auth/signout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
    await context.clock.fastForward('10:00');
    const door = (page) => page.getByText('Sign in with KRNL Cloud', { exact: true });
    await Promise.all([door(tab).waitFor(), door(other).waitFor()]);
    await picture('6-both-out', other);
    await door(tab).click();
    await inside.or(email).waitFor();
    if (await email.count()) await signIn();
    await inside.waitFor();
    await other.getByText(/1 of 2 seats/).waitFor();
    assert.equal(other.url(), people);
    await picture('7-both-in', other);
    assert.deepEqual(errors, []);
  } catch (e) {
    const tab = context.pages()[0];
    if (tab) {
      console.error('Stopped at', new URL(tab.url()).origin, new URL(tab.url()).pathname, /cloud-staying\.mjs:\d+/.exec(e.stack)?.[0]);
      await shot('staying-stop', tab);
    }
    throw new Error(String(e).split('\n')[0].replace(/[?#].*$/, ''));
  } finally {
    await context.close();
    tunnel.close();
  }
}
