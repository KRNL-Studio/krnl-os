// Each way linking a what changed? product can fail shows the server's own message in the link panel.
// A stand-in what changed? runs in this process over HTTPS on the origin the verify instance trusts
// (ATLAS_VERIFY_WHAT_CHANGED_ORIGIN and _CA, set before `up`; see features/releases.md). It answers the
// way the real /api/integration/krnl route does: 401 for a token it does not know, 403 for a product mismatch.
// ATLAS_VERIFY_FIXTURE_KEY is the private key that goes with the _CA certificate.
import https from 'node:https';
import fs from 'node:fs';

const PORT = Number(new URL(process.env.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN).port);
const PRODUCT = 'tool-product';
const key = fs.readFileSync(process.env.ATLAS_VERIFY_FIXTURE_KEY);
const cert = fs.readFileSync(process.env.ATLAS_VERIFY_WHAT_CHANGED_CA);

const snapshot = {
  products: [{ id: PRODUCT, name: 'Tool', slug: 'tool', timezone: 'UTC', autoPublishOnDeploy: false }],
  entries: [], releases: [], destinations: [], deliveries: [], audiences: [],
};

function start(seen) {
  const server = https.createServer({ key, cert }, (req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      seen.push({ url: req.url, command: JSON.parse(raw || '{}').command });
      if (req.url !== '/api/integration/krnl') return send(404, { ok: false, error: { code: 'not_found', message: 'No such route' } });
      if (token === 'revoked-token') return send(401, { ok: false, error: { code: 'unauthorized', message: 'Token revoked' } });
      if (token === 'other-product-token') return send(403, { ok: false, error: { code: 'forbidden', message: 'Product mismatch' } });
      if (token === 'wide-token') return send(200, { ok: true, data: { ...snapshot, products: [...snapshot.products, { ...snapshot.products[0], id: 'second-product', slug: 'second' }] } });
      if (token === 'html-token') { res.writeHead(502, { 'content-type': 'text/html' }); return res.end('<html>Bad gateway</html>'); }
      if (token === 'good-token') return send(200, { ok: true, data: snapshot });
      return send(401, { ok: false, error: { code: 'unauthorized', message: 'Invalid API token' } });
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}
const stop = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  const status = () => rpc('query', 'whatChanged:status', { projectId });
  if ((await status()).linked) await rpc('action', 'whatChanged:unlink', { projectId });
  const seen = [];
  let server = await start(seen);
  try {
    await page.goto(url(`${state.routes.project}/releases`));
    await settle();
    // Where this server can enable releases, the manual form is the dialog's Self-hosted tab.
    // Set up releases opens the enable dialog where this server can enable releases, or the link form where it cannot.
    await page.getByRole('button', { name: 'Set up releases' }).first().click();
    await page.getByRole('dialog').waitFor();
    const selfHosted = page.getByRole('tab', { name: 'Self-hosted' });
    if (await selfHosted.count()) {
      await selfHosted.click();
      // Opening it asked the provisioning route for the person's products. Only the link's own calls count below.
      await settle();
      seen.length = 0;
    }
    const origin = page.getByLabel('Service address');
    const product = page.getByLabel('Product ID');
    const token = page.getByLabel('Product token');
    const alert = page.getByRole('alert');
    const attempt = async (name, { address = `https://127.0.0.1:${PORT}`, secret, expect }) => {
      await origin.fill(address);
      await product.fill(PRODUCT);
      await token.fill(secret);
      await page.getByRole('button', { name: 'Save link' }).click();
      await alert.waitFor();
      const text = (await alert.innerText()).trim();
      if (!text.includes(expect)) throw new Error(`${name}: expected "${expect}", the panel said "${text}"`);
      if (text.includes('Check the approved service address, the product ID and the credential')) throw new Error(`${name}: the generic message is back`);
      if ((await status()).linked) throw new Error(`${name}: a failed link was saved`);
      await shot(name);
      console.error(`${name}: ${text}`);
      return text;
    };
    const said = {};
    said.origin = await attempt('1-origin-not-approved', { address: `https://127.0.0.1:${PORT + 1}`, secret: 'good-token', expect: 'Use an approved what changed? HTTPS origin' });
    if (seen.length) throw new Error('an unapproved origin was contacted');
    said.http = await attempt('1b-origin-http', { address: `http://127.0.0.1:${PORT}`, secret: 'good-token', expect: 'Use an approved what changed? HTTPS origin' });
    said.rejected = await attempt('2-token-rejected', { secret: 'revoked-token', expect: 'did not accept this token' });
    said.other = await attempt('3-token-other-product', { secret: 'other-product-token', expect: 'different product' });
    said.more = await attempt('4-token-more-than-product', { secret: 'wide-token', expect: 'more than this one product' });
    said.wrong = await attempt('5-not-what-changed', { secret: 'html-token', expect: 'not like what changed? does' });
    await stop(server);
    server = null;
    said.down = await attempt('6-service-unreachable', { secret: 'good-token', expect: 'Could not reach what changed?' });
    if (new Set(Object.values(said)).size < 6) throw new Error('two of the cases said the same thing');
    // The same credential links once the service is back.
    server = await start(seen);
    await page.getByRole('button', { name: 'Save link' }).click();
    await page.getByRole('alert').waitFor({ state: 'detached', timeout: 15_000 });
    await page.getByRole('radio', { name: /Log/ }).waitFor({ timeout: 15_000 });
    if (!(await status()).linked) throw new Error('the link was not saved');
    await shot('7-linked-after-service-returns');
    await rpc('action', 'whatChanged:unlink', { projectId });
    console.error(JSON.stringify(said, null, 1));
  } finally {
    if (server) await stop(server);
  }
};
