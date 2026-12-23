// Run by the ignored ais_browser test through the verify skill. Someone lets an AI in to all their spaces, reads what
// the page says of one nobody knows, and gives an older connection the rest of their spaces.
import assert from 'node:assert/strict';
import { dashboard } from './cloud-comp.mjs';

const origin = 'https://app.krnlcloud.test';
const SPACES = ["Alice's own", 'Harbour & Fennel Design Studio', 'Client'];

export default async function ({ page, shot }) {
  const { cookie, consent, unknown, widen } = JSON.parse(process.env.TEST_AIS);
  const phone = page.viewportSize().width === 390;
  const viewport = phone ? page.viewportSize() : { width: 1440, height: 900 };
  await dashboard(page, viewport, async (tab, dark) => {
    const picture = async (state) => {
      assert.ok(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${state} is too wide`);
      const height = await tab.evaluate(() => document.documentElement.scrollHeight);
      await tab.setViewportSize({ width: viewport.width, height: Math.max(viewport.height, height) });
      await shot(`ais-${state}-${phone ? 'phone' : 'desktop'}-${dark ? 'dark' : 'light'}`, tab);
      await tab.setViewportSize(viewport);
    };
    const named = async () => {
      for (const name of SPACES) await tab.getByRole('listitem').filter({ hasText: name }).waitFor();
    };
    // Nothing leaves this machine: the places a person is sent back to answer here.
    const back = (to) => tab.route(to, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Back</title>' }));
    await back('https://claude.ai/**');
    await back('https://alice.krnlcloud.test/**');
    const [name, ...value] = cookie.split('=');
    await tab.context().addCookies([{ name, value: value.join('='), url: origin, secure: true, httpOnly: true }]);

    await tab.goto(origin + unknown);
    await tab.getByText('Not verified.').waitFor();
    assert.equal(await tab.getByRole('button', { name: 'Allow read and edit' }).count(), 0);
    await picture('1-unknown');

    await tab.goto(origin + consent);
    await tab.getByRole('heading', { level: 1, name: 'Give claude.ai access to your spaces?' }).waitFor();
    await tab.getByText('Verified as Claude').waitFor();
    await named();
    await picture('2-consent');
    await tab.getByRole('button', { name: 'Allow read and edit' }).click();
    await tab.waitForURL('https://claude.ai/**');
    assert.ok(new URL(tab.url()).searchParams.get('code'));

    await tab.goto(origin + widen);
    await tab.getByRole('heading', { level: 1, name: 'Use claude.ai in all your spaces?' }).waitFor();
    await named();
    await picture('3-widen');
    await tab.getByRole('button', { name: 'Use it in all my spaces' }).click();
    await tab.waitForURL('https://alice.krnlcloud.test/connections');
  });
}
