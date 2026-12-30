// Run by the ignored open_trial_browser test through the verify skill. Each owner is at one point of a
// trial with no card. The first one starts theirs here.
import assert from 'node:assert/strict';
import { dashboard } from './cloud-comp.mjs';

const origin = 'https://app.krnlcloud.test';

export default async function ({ page, shot }) {
  const owners = JSON.parse(process.env.TEST_OWNERS);
  const phone = page.viewportSize().width === 390;
  const viewport = phone ? page.viewportSize() : { width: 1440, height: 900 };
  await dashboard(page, viewport, async (tab, dark) => {
    const picture = async (state) => {
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${state} is too wide`);
      const height = await tab.evaluate(() => document.documentElement.scrollHeight);
      await tab.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, height) });
      await shot(`trial-${state}-${phone ? 'phone' : 'desktop'}-${dark ? 'dark' : 'light'}`, tab);
      await tab.setViewportSize(viewport);
    };
    const as = async (owner) => {
      const [name, value] = owners[owner].split('=');
      await tab.context().clearCookies();
      await tab.context().addCookies([{ name, value, url: origin, secure: true, httpOnly: true }]);
      await tab.goto(origin);
    };
    const plan = tab.getByRole('link', { name: 'Choose a plan' });
    const start = tab.getByRole('button', { name: 'Start free trial' });

    await as('new');
    await tab.getByText(/Free for 14 days, no card needed/).waitFor();
    await picture('1-start');
    await tab.getByLabel('Name', { exact: true }).fill('Studio');
    await tab.getByRole('textbox', { name: 'Address' }).fill('studio');
    await tab.getByRole('radio', { name: /Team/ }).check();
    await tab.getByRole('spinbutton', { name: 'Seats' }).fill('5');
    await tab.getByText(/A trial has up to 3 seats/).waitFor();
    await picture('1-start-team');
    await start.click();
    await tab.getByText('Provisioning', { exact: true }).waitFor();
    await tab.getByText('This page updates automatically.', { exact: true }).waitFor();
    await tab.getByText('studio.krnlcloud.test · Team · 3 seats').waitFor();
    assert.match(tab.url(), /\/workspaces\/[0-9a-f-]+\/status$/);
    await picture('2-being-set-up');
    // It asks by itself, and leaves the keyboard where it is.
    const refresh = tab.getByRole('link', { name: 'Refresh status' });
    await refresh.focus();
    let loads = 0;
    tab.on('load', () => { loads += 1; });
    const asked = () => tab.waitForResponse((res) => res.url() === tab.url() && !res.request().isNavigationRequest());
    assert.equal((await (await asked()).json()).status, 'provisioning');
    assert.ok(await refresh.evaluate((link) => link === document.activeElement));
    assert.equal(loads, 0);
    // The test app finishes the set-up. Nobody presses anything.
    await tab.request.post(`${origin}/test/finish`);
    await tab.getByText('Ready', { exact: true }).waitFor();
    assert.equal(await tab.title(), 'Ready: Studio · KRNL Cloud');
    await tab.getByRole('link', { name: 'Open workspace' }).waitFor();
    assert.equal(loads, 1);
    await picture('2-ready');

    await as('running');
    await tab.getByText(/Free trial until/).waitFor();
    await tab.getByRole('link', { name: 'Open workspace' }).waitFor();
    await picture('3-running');
    await plan.click();
    await tab.getByText(/You keep the free days you have left/).waitFor();
    await picture('3-running-choose-a-plan');

    await as('soon');
    await tab.getByText(/Your free trial ends on/).waitFor();
    await picture('4-three-days-left');

    await as('late');
    await tab.getByText(/All free trials are taken right now\. The next one opens on/).waitFor();
    assert.equal(await start.count(), 0);
    await picture('5-at-capacity');

    await as('paused');
    await tab.getByText('Paused', { exact: true }).waitFor();
    await tab.getByText(/Nothing is deleted yet/).waitFor();
    await picture('6-paused');
    await plan.click();
    await tab.getByRole('button', { name: 'Continue to payment' }).waitFor();
    await picture('6-paused-choose-a-plan');

    await as('back');
    await tab.getByText('Ready', { exact: true }).waitFor();
    assert.equal(await plan.count(), 0);
    await picture('7-back');
  });
}
