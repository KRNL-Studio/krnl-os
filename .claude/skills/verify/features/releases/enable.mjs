// Enable releases (KOB-8 step 4): the dialog, the server-to-server calls it makes, and what unlinking does.
// A stand-in what changed? runs in this process over HTTPS on the origin the verify instance trusts
// (ATLAS_VERIFY_WHAT_CHANGED_ORIGIN, _CA and ATLAS_VERIFY_FIXTURE_KEY, set before `up`; see features/releases.md).
// It checks the signed assertion KRNL OS sends the way what changed? does (provision-standin.mjs), so a wrong claim
// fails here as it would there. The verify instance answers WorkOS for its one dev user (hub/verify/workosStandin.ts).
//
// Shows: Enable with the address pre-filled, a taken address with its suggestion, what changed? being down, enabling
// once it is back, "Use an existing product" with the workspace picker, the Self-hosted form, unlinking (the token is
// revoked), enabling again (same product, new token), and an unlink whose revoke fails (the person is told).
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
  const say = (text) => console.error(text);
  // Let the dialog and page finish fading in, so a screenshot shows the state and not the animation.
  const look = async (name) => { await page.waitForTimeout(400); return shot(name); };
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
    // A clean start: nothing linked from an earlier run.
    if ((await status()).linked) await rpc('action', 'whatChanged:unlink', { projectId });
    const before = await status();
    check(before.provisioning === ORIGIN, 'the instance is not set up to enable releases (is the fixture set before up?)');
    check(before.linked === false, 'a link was left behind');

    // 1. The empty page offers Enable releases, and the dialog opens on a new changelog with the address filled in.
    await page.goto(url(`${state.routes.project}/releases`));
    await settle();
    await look('1-releases-not-enabled');
    await page.getByRole('button', { name: 'Enable releases' }).first().click();
    await dialog.getByLabel('Changelog address').waitFor();
    check((await dialog.getByLabel('Changelog address').inputValue()) === 'launch', 'the address was not made from the project name');
    check((await dialog.getByLabel('what changed? workspace').inputValue()) === personal, 'the workspace did not default to their own');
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
    await page.getByRole('tab', { name: /Log/ }).waitFor({ timeout: 20_000 });
    await look('5-enabled');
    const enabled = await status();
    check(enabled.linked && enabled.origin === ORIGIN, 'enable did not save the link');
    check(standin.liveTokens().length === 1, `expected one live token, found ${standin.liveTokens().length}`);
    const token = standin.liveTokens()[0];
    check(!JSON.stringify(enabled).includes(token.token), 'the token came back to the browser');
    check(enabled.productId === token.productId, 'the saved product is not the one the token is for');
    check(lastEnable().args.slug === 'launch-2' && lastEnable().args.workspaceId === personal, 'enable asked for the wrong address or workspace');
    const link = page.getByRole('link', { name: /Public changelog/ });
    if (await link.count()) check((await link.getAttribute('href')) === `${ORIGIN}/launch-2`, 'the public changelog link is wrong');

    // 5. Use an existing product, in another workspace. The old token is revoked in what changed?.
    await page.getByRole('button', { name: 'Manage link' }).click();
    await dialog.getByRole('radio').first().waitFor();
    check(/Change the linked product/.test(await dialog.getByRole('heading').first().innerText()), 'the linked dialog has the wrong title');
    check((await dialog.getByRole('tab', { name: 'New changelog' }).count()) === 0, 'a linked project offered a new changelog');
    await noOverflow('existing');
    await look('6-use-existing-product');
    await dialog.getByLabel('what changed? workspace').selectOption('ws_studio');
    await dialog.locator('label', { hasText: 'Mobile app' }).click();
    await noOverflow('existing in Studio');
    await look('7-existing-in-another-workspace');

    // 6. The manual form is still there for a self-hosted what changed?.
    await dialog.getByRole('tab', { name: 'Self-hosted what changed?' }).click();
    for (const label of ['Service address', 'Product ID', 'Product token']) await dialog.getByLabel(label).waitFor();
    await dialog.getByRole('button', { name: 'Save link' }).waitFor();
    await noOverflow('self-hosted');
    await look('8-self-hosted-form');
    await dialog.getByRole('tab', { name: 'Use an existing product' }).click();
    await dialog.locator('label', { hasText: 'Mobile app' }).click();
    await dialog.getByRole('button', { name: 'Use this product' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 20_000 });
    const moved = await status();
    check(moved.linked && moved.productId !== enabled.productId, 'the link did not move to the chosen product');
    check(standin.liveTokens().length === 1 && standin.liveTokens()[0].workspaceId === 'ws_studio', 'the old token is still live, or the new one is in the wrong workspace');
    check(calls('token.revoke').length === 1, 'the replaced token was not revoked');
    await look('9-moved-to-another-product');

    // 7. Unlink revokes the token, then drops the link.
    await page.getByRole('button', { name: 'Manage link' }).click();
    await dialog.getByRole('button', { name: 'Unlink' }).click();
    await dialog.waitFor({ state: 'detached', timeout: 20_000 });
    await page.getByRole('button', { name: 'Enable releases' }).first().waitFor();
    check(!(await status()).linked, 'unlink left the link');
    check(standin.liveTokens().length === 0, 'unlink left a live token in what changed?');
    check(calls('token.revoke').length === 2, 'unlink did not call revoke');
    await look('10-unlinked-token-revoked');

    // 8. Enabling again gives back the same product with a new token.
    const product = standin.products.find((p) => p.krnlProject?.id === projectId && p.workspaceId === personal);
    await page.getByRole('button', { name: 'Enable releases' }).first().click();
    await dialog.getByLabel('Changelog address').waitFor();
    await dialog.getByLabel('Changelog address').fill('launch-2');
    await dialog.getByRole('button', { name: 'Enable', exact: true }).click();
    await page.getByRole('tab', { name: /Log/ }).waitFor({ timeout: 20_000 });
    const again = await status();
    check(again.productId === product.id, 'enabling again made another product');
    check(standin.liveTokens().length === 1 && standin.liveTokens()[0].id !== token.id, 'enabling again did not give a new token');

    // 9. An unlink whose revoke fails still drops the link and tells the person what to do.
    standin.override = (call) => (call.command === 'token.revoke' ? 'drop' : undefined);
    await page.getByRole('button', { name: 'Manage link' }).click();
    await dialog.getByRole('button', { name: 'Unlink' }).click();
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
    if ((await status().catch(() => ({ linked: false }))).linked) await rpc('action', 'whatChanged:unlink', { projectId }).catch(() => {});
    if (server) await stop(server);
  }
};
