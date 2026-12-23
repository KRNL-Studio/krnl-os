// Run by the ignored comp_checkout_browser test through the verify skill.
// Keep the dashboard origin and response headers. Only the local test app handles requests.
import assert from 'node:assert/strict';
import { proxy } from './cloud-people.mjs';

export default ({ page, shot }) => dashboard(page, page.viewportSize(), (tab) => checkout(tab, shot));

/** Runs `visit` in a tab of its own that reaches the test app at the dashboard's real address. It takes the errors it
 *  expects out of the list, and any that are left fail the run. */
export async function dashboard(page, viewport, visit) {
  const tunnel = await proxy({ dashboardOnly: true });
  const dark = await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const context = await page.context().browser().newContext({
    proxy: { server: `http://127.0.0.1:${tunnel.address().port}` },
    ignoreHTTPSErrors: true,
    viewport,
    isMobile: viewport.width === 390,
    hasTouch: viewport.width === 390,
    colorScheme: dark ? 'dark' : 'light',
  });
  try {
    const tab = await context.newPage();
    const errors = [];
    tab.on('pageerror', (e) => errors.push(e.message));
    tab.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await visit(tab, dark, errors);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
    tunnel.close();
  }
}

async function checkout(page, shot) {
  const dashboard = 'https://app.krnlcloud.test';
  const [name, value] = process.env.TEST_OWNER.split('=');
  await page.context().addCookies([{ name, value, url: dashboard, secure: true, httpOnly: true }]);
  await page.goto(dashboard);
  const size = page.viewportSize().width === 390 ? 'phone' : 'desktop';
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const cancel = page.getByRole('button', { name: 'Cancel reservation' });
  const review = page.getByRole('link', { name: 'Review checkout' });
  await cancel.waitFor();
  await page.getByText(/open checkout is still holding/).waitFor();
  const checkoutUrl = await review.getAttribute('href');
  await fits();
  await shot(`cancel-${size}`, page);
  await page.getByRole('link', { name: 'Fixture' }).click();
  const status = page.url();
  assert.match(status, /\/status$/);
  await page.getByRole('heading', { level: 1, name: 'Fixture' }).waitFor();
  await page.getByText('Pending checkout', { exact: true }).waitFor();
  await page.getByText('studio.krnlcloud.test · Solo · 1 seat').waitFor();
  assert.equal(await review.getAttribute('href'), checkoutUrl);
  await fits();
  await shot(`status-${size}`, page);
  await cancel.click();
  await page.getByRole('heading', { level: 1, name: 'Name your workspace' }).waitFor();
  await page.reload();
  assert.equal(await cancel.count(), 0);
  const expired = await page.request.get(status, { headers: { Accept: 'application/json' } });
  assert.equal((await expired.json()).status, 'reservation_expired');
  await page.getByLabel('Name', { exact: true }).fill('Studio');
  await page.getByRole('textbox', { name: 'Address' }).fill('studio');
  await page.getByRole('radio', { name: /Team/ }).check();
  await page.getByRole('spinbutton', { name: 'Seats' }).fill('4');
  await page.getByRole('button', { name: 'Reserve workspace' }).click();
  await review.click();
  await page.getByRole('heading', { name: 'Start your workspace' }).waitFor();
  const text = await page.getByRole('main').innerText();
  assert.match(text, /Team with 4 seats · Free until .*?, 12:05 UTC\./);
  assert.match(text, /No card required/);
  assert.doesNotMatch(text, /Dodo|trial/);
  for (const [name, path] of [['Terms', '/terms'], ['Privacy Policy', '/privacy']]) {
    assert.equal(await page.getByRole('main').getByRole('link', { name }).getAttribute('href'), path);
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await shot(`comp-${size}`, page);
  await page.getByRole('button', { name: 'Start free workspace' }).click();
  await page.getByText('Provisioning', { exact: true }).waitFor();
  await page.reload();
  await page.getByText('Provisioning', { exact: true }).waitFor();
  await page.getByText(/Seats are fixed/).waitFor();
}
