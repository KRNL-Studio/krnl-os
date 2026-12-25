// Run by the ignored seat_browser test through the verify skill. Each person is at one point of the Personal space
// that comes with a Team seat. The first one opens theirs here.
import assert from 'node:assert/strict';
import { dashboard } from './cloud-comp.mjs';

const origin = 'https://app.krnlcloud.test';

export default async function ({ page, shot }) {
  const owners = JSON.parse(process.env.TEST_OWNERS);
  const phone = page.viewportSize().width === 390;
  const viewport = phone ? page.viewportSize() : { width: 1440, height: 900 };
  await dashboard(page, viewport, async (tab, dark, errors) => {
    const picture = async (state) => {
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${state} is too wide`);
      const height = await tab.evaluate(() => document.documentElement.scrollHeight);
      await tab.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, height) });
      await shot(`seat-${state}-${phone ? 'phone' : 'desktop'}-${dark ? 'dark' : 'light'}`, tab);
      await tab.setViewportSize(viewport);
    };
    const as = async (owner) => {
      const [name, value] = owners[owner].split('=');
      // A page that waits must not ask between two people's cookies.
      await tab.goto('about:blank');
      await tab.context().clearCookies();
      await tab.context().addCookies([{ name, value, url: origin, secure: true, httpOnly: true }]);
      await tab.goto(origin);
    };
    const open = tab.getByRole('button', { name: 'Open your Personal space' });

    await as('new');
    await tab.getByRole('heading', { name: 'Your Personal space' }).waitFor();
    await picture('1-offer');
    await tab.getByRole('textbox', { name: 'Address' }).fill('team');
    await open.click();
    await tab.getByText('That address is taken. Choose another.').waitFor();
    assert.match(errors.splice(0).join(), /status of 409 \(Conflict\)$/);
    await picture('2-taken');
    await tab.getByRole('textbox', { name: 'Address' }).fill('new-own');
    await open.click();
    await tab.getByText('It comes with your Team seat, so there is nothing to pay.').waitFor();
    assert.equal(await open.count(), 0);
    await picture('3-being-set-up');

    await as('has');
    await tab.getByText('It comes with your Team seat, so there is nothing to pay.').waitFor();
    assert.equal(await tab.getByRole('link', { name: 'Choose a plan' }).count(), 0);
    await picture('4-ready');

    await as('left');
    await tab.getByText(/You no longer have the Team seat/).waitFor();
    await tab.getByRole('link', { name: 'Choose a plan' }).waitFor();
    await picture('5-seat-ended');

    await as('paused');
    await tab.getByText(/Nothing is deleted yet/).waitFor();
    await picture('6-paused');
  });
}
