// The released, pinned overlay (docs/devmode.md): the file this instance serves for the newest released
// version is the committed one, cached for a year, and a page that adds it with its hash gets dev mode.
// A page that gets the hash wrong gets nothing, and the frame tells an overlay it no longer serves to update.
// The test app does what the package's loader does: leaves the config on the page and adds the script with
// integrity and crossorigin.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { siteFor } from './journey.mjs';

const PORT = 47311;
const APP = `http://localhost:${PORT}`;

/** The newest released version, from the manifest in this checkout. */
function released() {
  const hub = path.join(process.cwd(), 'hub');
  const { versions } = JSON.parse(fs.readFileSync(path.join(hub, 'src/devmode/releases.json'), 'utf8'));
  const version = Object.keys(versions).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
  return { version, integrity: versions[version].integrity, file: path.join(hub, 'public/devmode/v', version, 'overlay.js') };
}

const page = (base, site, version, integrity, config) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Pinned overlay test</title></head>
<body><h1>Pinned overlay test</h1>
<script>
  // What the loader does when dev mode opens.
  window.__krnlDevmode = ${JSON.stringify(config ?? { site, base })};
  const s = document.createElement('script');
  s.src = ${JSON.stringify(`${base}/devmode/v/${version}/overlay.js`)};
  s.integrity = ${JSON.stringify(integrity)};
  s.crossOrigin = 'anonymous';
  s.onerror = () => { document.title = 'overlay refused'; };
  document.head.appendChild(s);
</script></body></html>`;

export default async ({ page: tab, state, rpc, shot }) => {
  const { version, integrity, file } = released();
  const base = state.url;
  const site = await siteFor(rpc, state.ids.projectId, 'Test app', APP);
  const fails = [];
  const check = (ok, what) => { if (!ok) fails.push(what); };
  let wrongHash = false;
  let config = null;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(base, site, version, wrongHash ? `sha384-${'A'.repeat(64)}` : integrity, config));
  });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const bar = () => tab.getByRole('toolbar', { name: 'KRNL OS dev mode' });
  const log = [];
  tab.on('console', (m) => log.push(`${m.type()}: ${m.text()}`));
  try {
    // 1. The served file is the committed file, with the cache an unchanging file can have.
    const res = await fetch(`${base}/devmode/v/${version}/overlay.js`);
    const body = Buffer.from(await res.arrayBuffer());
    check(res.status === 200, `status ${res.status}`);
    check(res.headers.get('cache-control') === 'public, max-age=31536000, immutable', `cache-control: ${res.headers.get('cache-control')}`);
    check(body.equals(fs.readFileSync(file)), 'the served file is not the committed one');
    check(`sha384-${createHash('sha384').update(body).digest('base64')}` === integrity, 'the served file does not match the manifest hash');
    check((await fetch(`${base}/devmode/v/9.9.9/overlay.js`)).status === 404, 'a version that was never released was served');

    // 2. A page that adds it with its hash gets dev mode, and the Connect card from the frame.
    await tab.goto(`${APP}/`);
    await bar().waitFor({ timeout: 15_000 });
    const connect = tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' });
    await connect.waitFor();
    const [popup] = await Promise.all([tab.waitForEvent('popup'), connect.click()]);
    await popup.getByRole('button', { name: 'Connect', exact: true }).click();
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
    // The links in the toolbar's menu lead to KRNL OS and nowhere else.
    await bar().getByRole('button', { name: 'More' }).click();
    const issues = await tab.getByRole('menuitem', { name: 'Open issues in KRNL OS' }).getAttribute('href');
    check(issues?.startsWith(`${base}/w/`), `issues link: ${issues}`);
    await shot('devmode-pinned-01-connected');

    // 3. A hash that does not match: the browser refuses the file, and nothing of dev mode is on the page.
    wrongHash = true;
    await tab.goto(`${APP}/`);
    await tab.waitForFunction(() => document.title === 'overlay refused', null, { timeout: 15_000 });
    check((await tab.locator('krnl-devmode').count()) === 0, 'an overlay with the wrong hash ran');
    check(log.some((l) => /integrity|digest/i.test(l)), `no integrity error in the console: ${log.slice(-3).join(' | ')}`);
    wrongHash = false;

    // 4. A config that is not a site and a KRNL OS origin: the overlay says so and does not start.
    config = { site, base: `${base}/api` };
    log.length = 0;
    await tab.goto(`${APP}/`);
    await tab.waitForFunction(() => document.querySelector('script[integrity]') !== null);
    await tab.waitForTimeout(1500);
    check((await tab.locator('krnl-devmode').count()) === 0, 'the overlay started on a config with a path in its origin');
    check(log.some((l) => /did not start/.test(l)), `no warning in the console: ${log.join(' | ')}`);
    config = null;

    // 5. The frame serves this protocol and the one before, and tells an older or newer overlay why not.
    await tab.goto(`${APP}/`);
    await bar().waitFor();
    const asked = await tab.evaluate(
      ([frameUrl, base]) =>
        new Promise((resolve) => {
          const f = document.createElement('iframe');
          const answers = {};
          window.addEventListener('message', (e) => {
            // The frame also sends events (its height, signed in) with no id: only answers count.
            if (e.origin !== base || e.source !== f.contentWindow || typeof e.data?.id !== 'number') return;
            answers[e.data.id] = { version: e.data['krnl-devmode'], error: e.data.error?.code, message: e.data.error?.message };
            if (Object.keys(answers).length === 4) resolve(answers);
          });
          f.onload = () => {
            // id = the protocol spoken. 0 is older than the frame serves, 9 is newer than it knows.
            for (const v of [0, 1, 2, 9]) f.contentWindow.postMessage({ 'krnl-devmode': v, id: v, action: 'hello', args: {} }, base);
          };
          f.src = frameUrl;
          document.body.appendChild(f);
        }),
      [`${base}/api/devmode/frame?site=${site}`, base],
    );
    check(asked[0]?.error === 'outdated' && asked[0].message === 'Update @krnl/devmode to keep using dev mode', `protocol 0: ${JSON.stringify(asked[0])}`);
    check(asked[9]?.error === 'newer', `protocol 9: ${JSON.stringify(asked[9])}`);
    // 1 and 2 are served, at the version they spoke: this frame holds the token from step 2, so they get an answer.
    for (const v of [1, 2]) check(asked[v] && asked[v].error === undefined && asked[v].version === v, `protocol ${v}: ${JSON.stringify(asked[v])}`);
    if (fails.length) throw new Error(fails.join(' | '));
  } finally {
    server.close();
  }
};
