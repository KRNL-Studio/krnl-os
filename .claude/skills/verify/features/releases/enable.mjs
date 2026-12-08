// Enable releases (KOB-8 step 4): the dialog, the server-to-server calls it makes, and what unlinking does.
// A stand-in what changed? runs in this process over HTTPS on the origin the verify instance trusts
// (ATLAS_VERIFY_WHAT_CHANGED_ORIGIN, _CA and ATLAS_VERIFY_FIXTURE_KEY, set before `up`; see features/releases.md).
// It checks the signed assertion KRNL OS sends the way what changed? does (provision-standin.mjs), so a wrong claim
// fails here as it would there. The verify instance answers WorkOS for its one dev user (hub/verify/workosStandin.ts).
//
// Shows: Enable with the address pre-filled, a taken address with its suggestion, what changed? being down, enabling
// once it is back, adding a second product from "Use an existing product" with the workspace picker, the product
// switcher and the capture that asks which product (KOB-43), the Self-hosted form, unlinking one product (only its
// token is revoked), enabling again (same product, new token), and an unlink whose revoke fails (the person is told).
import https from 'node:https';
import fs from 'node:fs';
import { fixtureSecret } from '../../environment.mjs';
import { createStandin } from '../../../../../hub/tests/helpers/provision-standin.mjs';

const ORIGIN = process.env.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN;
const PORT = Number(new URL(ORIGIN).port);
const EMAIL = 'verify.owner@example.com';
const key = fs.readFileSync(process.env.ATLAS_VERIFY_FIXTURE_KEY);
const cert = fs.readFileSync(process.env.ATLAS_VERIFY_WHAT_CHANGED_CA);

function serve(standin) {
  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const request = new Request(`${ORIGIN}${req.url}`, {
          method: req.method,
          headers: req.headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
        });
        const response = await standin.handle(request);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      } catch {
        // A dead connection, which is what 'drop' means.
        req.socket.destroy();
      }
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}
const stop = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  const sub = state.user.split('|')[1];
  const issuer = new URL(state.url).origin;
  const standin = createStandin({ origin: ORIGIN, krnlOrigin: issuer, secrets: [fixtureSecret(ORIGIN)] });
  const personal = standin.personalId(EMAIL);
  standin.addWorkspace(personal, 'Verify workspace', [sub]);
  standin.addWorkspace('ws_studio', 'Studio', [sub]);
  standin.addWorkspace('ws_other', 'Other team', ['someone-else']);
  standin.addProduct(personal, 'Docs site', 'docs-site');
  standin.addProduct('ws_studio', 'Mobile app', 'mobile-app');
  standin.addProduct('ws_other', 'Launch', 'launch');

  const status = () => rpc('query', 'whatChanged:status', { projectId });
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const dialog = page.getByRole('dialog');
  // Unlink asks first, on an alert dialog over the Enable releases dialog: Cancel has the focus, Escape is Cancel.
  const ask = page.getByRole('alertdialog');
  const unlinkConfirmed = async (name) => {
    await dialog.getByRole('button', { name: `Unlink ${name}` }).click();
    await ask.getByRole('heading', { name: `Unlink ${name}?` }).waitFor();
    await ask.getByRole('button', { name: 'Unlink', exact: true }).click();
    // The question stays until the unlink has finished. While it shows, the dialog under it is hidden from role
    // queries, so a wait for that dialog to go would end at once.
    await ask.waitFor({ state: 'detached', timeout: 20_000 });
  };
  const say = (text) => console.error(text);
  // Let the dialog and page finish fading in, so a screenshot shows the state and not the animation.
  const look = async (name) => { await page.waitForTimeout(400); return shot(name); };
  // Manage products, the products and the public changelog sit in the header's "⋯" menu.
  const openMore = async () => { await page.getByRole('button', { name: 'More actions' }).click(); await page.getByRole('menu').waitFor(); };
  const more = async (name) => { await openMore(); await page.getByRole('menuitem', { name, exact: true }).click(); };
  /** The product the "⋯" menu has ticked, or null with only one product (no Product group then). */
  const productInMenu = async () => {
    await openMore();
    const ticked = await page.getByRole('menuitem').evaluateAll((items) => items.filter((i) => i.querySelector('svg.lucide-check')).map((i) => i.textContent.trim()));
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'detached' });
    return ticked[0] ?? null;
  };
  const noOverflow = async (label) => {
    const wide = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"]');
      return { page: document.documentElement.scrollWidth - innerWidth, dialog: d ? d.scrollWidth - d.clientWidth : 0 };
    });
    check(wide.page <= 0 && wide.dialog <= 0, `${label}: sideways overflow ${JSON.stringify(wide)}`);
  };
  const calls = (command) => standin.calls.filter((c) => c.command === command);
  const lastEnable = () => calls('product.enable').at(-1);

  let server = await serve(standin);
  try {
    // A clean start: nothing linked from an earlier run, and a finished issue to capture.
    for (const p of (await status()).products) await rpc('action', 'whatChanged:unlink', { projectId, productId: p.productId });
    await rpc('mutation', 'issues:create', { projectId, title: 'Shorter release notes', status: 'done' });
    const before = await status();
    check(before.provisioning === ORIGIN, 'the instance is not set up to enable releases (is the fixture set before up?)');
    check(before.linked === false, 'a link was left behind');

    // 1. The empty page offers Enable releases, and the dialog opens on a new changelog with the address filled in.
    await page.goto(url(`${state.routes.project}/releases`));
    await settle();
    await look('1-releases-not-enabled');
    await page.getByRole('button', { name: 'Set up releases' }).first().click();
    await dialog.getByLabel('Changelog address').waitFor();
    check((await dialog.getByLabel('Changelog address').inputValue()) === 'launch', 'the address was not made from the project name');
    // The system Select shows the chosen workspace by name.
    check((await dialog.getByRole('combobox', { name: 'Changelog workspace' }).textContent()).includes('Verify workspace (yours)'), 'the workspace did not default to their own');
    await noOverflow('dialog');
    await look('2-enable-dialog');

    // 2. A taken address: our words, what changed?'s suggestion as a button, nothing saved.
    await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
    const alert = dialog.getByRole('alert');
    await alert.waitFor();
    const taken = (await alert.innerText()).trim();
    check(taken.includes('The address "launch" is taken by another workspace') && taken.includes('Try "launch-2"'), `taken address said: ${taken}`);
    check(!taken.includes('KRNL OS user') && !/ws_|wc_/.test(taken), 'the message leaked an identifier');
    await dialog.getByRole('button', { name: 'Use launch-2' }).waitFor();
    check(!(await status()).linked, 'a refused enable was saved');
    const first = lastEnable();
    check(first.identity?.sub === sub && first.identity.email === EMAIL, `the assertion named ${JSON.stringify(first.identity)}`);
    check(first.args.krnlProject.id === projectId && first.args.krnlProject.url.startsWith(`${issuer}/w/`), 'the project handed over was wrong');
    await noOverflow('taken address');
    await look('3-address-taken');
    say(`taken: ${taken}`);

    // 3. what changed? down: our own words, nothing saved. Then it comes back.
    await dialog.getByRole('button', { name: 'Use launch-2' }).click();
    check((await dialog.getByLabel('Changelog address').inputValue()) === 'launch-2', 'the suggestion was not used');
    await stop(server);
    server = null;
    await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
    await alert.waitFor();
    const down = (await alert.innerText()).trim();
    check(down.includes('what changed? is not available right now') && down.includes('Nothing was saved'), `down said: ${down}`);
    check(!/ECONN|fetch failed|127\.0\.0\.1/.test(down), 'the message leaked a network detail');
    check(!(await status()).linked, 'enable saved a link while what changed? was down');
    await noOverflow('down');
    await look('4-service-down');
    say(`down: ${down}`);
    server = await serve(standin);

    // 4. Back again: it enables, the dialog closes and the Releases screens open.
    await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.getByRole('radio', { name: /Log/ }).waitFor({ timeout: 20_000 });
    await look('5-enabled');
    const enabled = await status();
    check(enabled.linked && enabled.products.length === 1 && enabled.products[0].origin === ORIGIN, 'enable did not save the link');
    check(enabled.products[0].name === 'Launch' && enabled.products[0].slug === 'launch-2', `the link is called ${JSON.stringify(enabled.products[0])}`);
    check(standin.liveTokens().length === 1, `expected one live token, found ${standin.liveTokens().length}`);
    const token = standin.liveTokens()[0];
    check(!JSON.stringify(enabled).includes(token.token), 'the token came back to the browser');
    check(enabled.products[0].productId === token.productId, 'the saved product is not the one the token is for');
    check((await productInMenu()) === null, 'one product showed a switcher');
    check(lastEnable().args.slug === 'launch-2' && lastEnable().args.workspaceId === personal, 'enable asked for the wrong address or workspace');
    const [popup] = await Promise.all([page.waitForEvent('popup'), more('Public changelog')]);
    check(popup.url().startsWith(`${ORIGIN}/launch-2`), `the public changelog opened ${popup.url()}`);
    await popup.close();

    // 5. Add a second product: an existing one, in another workspace. The first keeps its link and token.
    await more('Manage products');
    await dialog.getByLabel('Product name').waitFor();
    check(/Add a product/.test(await dialog.getByRole('heading').first().innerText()), 'the linked dialog has the wrong title');
    check((await dialog.getByLabel('Product name').inputValue()) === '', 'a second changelog was named after the project');
    await dialog.getByRole('tab', { name: 'Use an existing product' }).click();
    await dialog.getByRole('radio').first().waitFor();
    const here = dialog.locator('label', { hasText: 'linked here' });
    check((await here.count()) === 1 && (await here.getByRole('radio').isDisabled()), 'the product linked here was offered again');
    await noOverflow('existing');
    await look('6-use-existing-product');
    await dialog.getByRole('combobox', { name: 'Changelog workspace' }).click();
    await page.getByRole('option', { name: 'Studio', exact: true }).click();
    await dialog.locator('label', { hasText: 'Mobile app' }).click();
    await noOverflow('existing in Studio');
    await look('7-existing-in-another-workspace');

    // 6. The manual form is still there for a self-hosted what changed?.
    await dialog.getByRole('tab', { name: 'Self-hosted' }).click();
    for (const label of ['Service address', 'Product ID', 'Product token']) await dialog.getByLabel(label).waitFor();
    await dialog.getByRole('button', { name: 'Save link' }).waitFor();
    await noOverflow('self-hosted');
    await look('8-self-hosted-form');
    await dialog.getByRole('tab', { name: 'Use an existing product' }).click();
    await dialog.locator('label', { hasText: 'Mobile app' }).click();
    await dialog.getByRole('button', { name: 'Use this product' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 20_000 });
    const both = await status();
    check(both.products.map((p) => p.name).join() === 'Launch,Mobile app', `the links are ${JSON.stringify(both.products)}`);
    check(standin.liveTokens().length === 2 && standin.liveTokens().some((t) => t.workspaceId === 'ws_studio'), 'both products should hold a live token');
    check(calls('token.revoke').length === 0, 'adding a product revoked a token');
    const mobile = both.products[1].productId;

    // 7. The switcher: it opens Mobile app, the address keeps it, and a capture asks which product.
    check((await productInMenu()) === enabled.products[0].name, 'the switcher did not start on the first product');
    await more('Mobile app');
    await page.waitForURL((u) => u.searchParams.get('product') === mobile);
    await settle();
    await page.getByText('Finished, not in Mobile app’s log yet').waitFor();
    const captureTo = page.getByRole('combobox', { name: 'Capture to' });
    check((await captureTo.textContent()).includes('Mobile app'), 'the capture does not go to the product on screen');
    await noOverflow('switcher');
    await look('9-two-products-switcher');
    const sent = standin.calls.length;
    await page.getByRole('button', { name: /^Capture LAU-\d+ to Mobile app$/ }).first().click();
    await page.getByText(/in Mobile app’s log, privately/).waitFor();
    const captured = standin.calls.slice(sent).find((c) => c.command === 'entry.create');
    const mobileToken = standin.liveTokens().find((t) => t.productId === mobile);
    check(captured?.authorization === `Bearer ${mobileToken.token}` && captured.args.productId === mobile, 'the capture did not go to Mobile app with its token');
    await page.reload();
    await settle();
    check((await productInMenu()) === 'Mobile app', 'a reload lost the product');
    // A new release is written for Mobile app, says so, and its trail leads back to Mobile app's board.
    await page.getByRole('radio', { name: /Releases/ }).click();
    await page.getByRole('button', { name: 'New release' }).click();
    await page.waitForURL((u) => u.pathname.endsWith('/releases/new') && u.searchParams.get('product') === mobile);
    await settle();
    const back = page.getByRole('navigation', { name: 'Breadcrumb' }).getByRole('link', { name: 'Mobile app releases' });
    check((await back.getAttribute('href'))?.includes(`product=${mobile}`), 'the trail does not lead back to Mobile app');
    await look('9b-new-release-names-product');
    await back.click();
    await page.waitForURL((u) => u.searchParams.get('tab') === 'releases');
    await settle();
    check((await productInMenu()) === 'Mobile app', 'back on the board, the product changed');

    // 8. Unlink asks first. Escape keeps the product, and the focus goes back to Unlink.
    await more('Manage products');
    const opener = dialog.getByRole('button', { name: 'Unlink Mobile app' });
    await opener.click();
    await ask.getByRole('heading', { name: 'Unlink Mobile app?' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.textContent === 'Cancel');
    await look('10a-unlink-question');
    await page.keyboard.press('Escape');
    await ask.waitFor({ state: 'detached' });
    check(await dialog.isVisible(), 'Escape on the question closed the Enable releases dialog too');
    await page.waitForFunction(() => document.activeElement?.textContent === 'Unlink Mobile app');
    check((await status()).products.length === 2, 'Escape unlinked the product');
    // Confirmed, Unlink takes out the product on screen, revoking only its token.
    await unlinkConfirmed('Mobile app');
    await dialog.waitFor({ state: 'detached', timeout: 20_000 });
    const one = await status();
    check(one.products.length === 1 && one.products[0].productId === enabled.products[0].productId, 'unlink took out the wrong product');
    check(standin.liveTokens().length === 1 && standin.liveTokens()[0].productId === enabled.products[0].productId, 'unlink revoked the wrong token');
    check(calls('token.revoke').length === 1, 'unlink did not call revoke');
    await look('10-unlinked-one-product');
    await more('Manage products');
    await unlinkConfirmed('Launch');
    await dialog.waitFor({ state: 'detached', timeout: 20_000 });
    await page.getByRole('button', { name: 'Set up releases' }).first().waitFor();
    check(!(await status()).linked, 'unlink left the link');
    check(standin.liveTokens().length === 0, 'unlink left a live token in what changed?');
    check(calls('token.revoke').length === 2, 'unlink did not call revoke');

    // 9. Enabling again gives back the same product with a new token.
    const product = standin.products.find((p) => p.krnlProject?.id === projectId && p.workspaceId === personal);
    await page.getByRole('button', { name: 'Set up releases' }).first().click();
    await dialog.getByLabel('Changelog address').waitFor();
    await dialog.getByLabel('Changelog address').fill('launch-2');
    await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.getByRole('radio', { name: /Log/ }).waitFor({ timeout: 20_000 });
    const again = await status();
    check(again.products.length === 1 && again.products[0].productId === product.id, 'enabling again made another product');
    check(standin.liveTokens().length === 1 && standin.liveTokens()[0].id !== token.id, 'enabling again did not give a new token');

    // 10. An unlink whose revoke fails still drops the link and tells the person what to do.
    standin.override = (call) => (call.command === 'token.revoke' ? 'drop' : undefined);
    await more('Manage products');
    await unlinkConfirmed('Launch');
    await dialog.waitFor({ state: 'detached', timeout: 20_000 });
    const notice = page.getByRole('status').filter({ hasText: 'could not be revoked' });
    await notice.waitFor();
    const said = (await notice.innerText()).trim();
    check(said.includes('The link is removed') && said.includes('Agents'), `the notice said: ${said}`);
    check(!(await status()).linked, 'a failed revoke kept the link');
    check(standin.liveTokens().length === 1, 'the token should still be live in what changed? (the revoke was dropped)');
    await noOverflow('notice');
    await look('11-unlinked-revoke-failed');
    say(`not revoked: ${said}`);
    standin.override = null;
    await notice.getByRole('button', { name: 'Dismiss' }).click();

    // What KRNL OS sent, in one line each, so the run shows it signed for the person and nobody else.
    for (const c of standin.calls.filter((x) => x.path.endsWith('/provision'))) {
      check(c.authorization?.startsWith('KRNL '), 'a provisioning call was not an assertion');
      check(c.identity === null || (c.identity.sub === sub && c.identity.email === EMAIL), `a call was made as ${JSON.stringify(c.identity)}`);
    }
    say(JSON.stringify(standin.calls.filter((x) => x.path.endsWith('/provision')).map((c) => `${c.command} ${c.status}`)));
  } finally {
    standin.override = null;
    for (const p of (await status().catch(() => ({ products: [] }))).products) await rpc('action', 'whatChanged:unlink', { projectId, productId: p.productId }).catch(() => {});
    if (server) await stop(server);
  }
};
