// Dev mode, end to end and cross-site: a test app on http://localhost:<port> embeds the snippet from
// the KRNL OS verify instance on http://127.0.0.1:<port>. Connect through the popup, pin the Save
// button, and check the issue, its screenshots and the agent read.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const APP_PORT = 47311;
const OUT = process.env.DEVMODE_OUT ?? path.join(process.cwd(), '.verify/evidence/devmode');

function page(base, site) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Billing settings · Test app</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #f6f5f2; color: #222; }
  header { background: #222; color: #fff; padding: 14px 24px; font-weight: 600; }
  main { max-width: 640px; margin: 32px auto; padding: 24px; background: #fff; border-radius: 12px; }
  label { display: block; margin: 12px 0 4px; font-weight: 500; }
  input { width: 100%; padding: 8px 10px; font: inherit; border: 1px solid #ccc; border-radius: 8px; }
  .primary { margin-top: 16px; padding: 10px 18px; font: inherit; font-weight: 600; color: #fff; background: #2b59c3; border: 0; border-radius: 8px; }
  .card { margin-top: 20px; padding: 12px; border: 1px solid #eee; border-radius: 8px; }
</style>
<script src="${base}/devmode.js" data-site="${site}" data-build="abc1234" async></script>
</head><body>
<header>Test app</header>
<main>
  <h1>Billing</h1>
  <p>Your plan renews on 1 November.</p>
  <form id="billing" onsubmit="return false">
    <label for="email">Billing email</label>
    <input id="email" name="email" type="email" placeholder="you@example.com">
    <label for="card">Card number</label>
    <input id="card" name="card" autocomplete="cc-number">
    <button class="primary" data-testid="save" type="button" id="save">Save</button>
  </form>
  <div class="card" data-krnl-mask>Private customer note: VIP, owes 4,000</div>
</main>
<script>
  document.getElementById('save').addEventListener('click', async () => {
    const r = await fetch('/api/settings?session=s3cr3t', { method: 'POST', body: JSON.stringify({ plan: 'pro' }) });
    if (!r.ok) console.error('Save failed:', r.status, 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXRoaW5n');
  });
</script>
</body></html>`;
}

/** The project's site on this address: earlier runs' copies archived, one kept or made. */
export async function siteFor(rpc, projectId, name, origin) {
  const { sites } = await rpc('query', 'devmode:sites', { projectId });
  const mine = sites.filter((s) => s.origins.includes(origin));
  for (const s of mine.slice(1)) await rpc('mutation', 'devmode:archiveSite', { siteId: s._id });
  return mine[0]?._id ?? (await rpc('mutation', 'devmode:saveSite', { projectId, name, origins: [origin] }));
}

export default async ({ page: tab, state, url, settle, shot, rpc }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const base = state.url;
  const appOrigin = `http://localhost:${APP_PORT}`;
  const projectId = state.ids.projectId;
  const siteId = await siteFor(rpc, projectId, 'Test app', appOrigin);
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/api/settings')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end('{"error":"plan is undefined"}');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page(base, siteId));
  });
  await new Promise((resolve) => server.listen(APP_PORT, '127.0.0.1', resolve));
  const log = [];
  tab.on('console', (m) => log.push(`${m.type()}: ${m.text()}`));
  try {
    // 1. The snippet is inert until #krnl.
    await tab.goto(`${appOrigin}/settings?tab=billing&token=secret123`);
    await tab.waitForTimeout(800);
    if (await tab.locator('krnl-devmode').count()) throw new Error('overlay loaded without #krnl');

    // 2. Open dev mode: toolbar and the Connect card from the KRNL OS frame.
    await tab.goto(`${appOrigin}/settings?tab=billing&token=secret123#krnl`);
    const card = tab.frameLocator('iframe[title="KRNL OS dev mode"]');
    const connect = card.getByRole('button', { name: 'Connect to KRNL OS' });
    await connect.waitFor({ timeout: 15_000 });
    await shot('devmode-1-connect-card');

    // 3. Approve in the KRNL OS popup.
    const [popup] = await Promise.all([tab.waitForEvent('popup'), connect.click()]);
    await popup.waitForLoadState();
    const approve = popup.getByRole('button', { name: 'Connect', exact: true });
    await approve.waitFor({ timeout: 20_000 });
    await popup.screenshot({ path: path.join(OUT, 'devmode-2-popup.png') });
    await approve.click();
    await popup.waitForEvent('close', { timeout: 10_000 }).catch(() => {});
    await tab.getByRole('toolbar', { name: 'KRNL OS dev mode' }).getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
    await shot('devmode-3-connected');

    // 4. Use the app first, so there is something to record: type, then press Save (it fails).
    await tab.locator('#email').fill('rohan@example.com');
    await tab.locator('#card').fill('4242 4242 4242 4242');
    await tab.getByTestId('save').click();
    await tab.waitForTimeout(500);

    // 5. Pencil: Alt+Shift+P, hover Save, click it, say what is wrong, Enter.
    await tab.locator('main h1').click();
    await tab.keyboard.press('Alt+Shift+P');
    await tab.getByTestId('save').hover();
    await tab.waitForTimeout(300);
    await shot('devmode-4-pencil-hover');
    await tab.getByTestId('save').click();
    const note = tab.getByRole('textbox', { name: 'What is wrong here?' });
    await note.waitFor();
    await note.fill('The request fails with a 500 and no message is shown.');
    await tab.getByRole('textbox', { name: 'Title' }).fill('Save does nothing');
    await shot('devmode-5-comment');
    await note.press('Enter');
    const toast = tab.getByRole('status').filter({ hasText: /LAU-\d+ added/ });
    await toast.waitFor({ timeout: 30_000 });
    const key = (await toast.textContent()).match(/LAU-\d+/)[0];
    await tab.waitForTimeout(500);
    await shot('devmode-6-filed');

    // 6. The issue, read back through the API.
    const issueId = (await toast.locator('a').getAttribute('href')).split('/').pop();
    const issue = await rpc('query', 'issues:get', { issueId });
    if (issue?.issue.title !== 'Save does nothing' || !issue.issue.labels.includes('pin')) throw new Error(`issue: ${JSON.stringify(issue?.issue)}`);
    if (issue.key !== key) throw new Error(`key ${issue.key} vs ${key}`);
    const pins = await rpc('query', 'devmode:issuePins', { issueId });
    fs.writeFileSync(path.join(OUT, 'pins.json'), JSON.stringify({ key, issueId, pins }, null, 2));
    if (pins.pins.length !== 1) throw new Error(`expected one pin, got ${pins.pins.length}`);
    const pin = pins.pins[0];
    if (pin.label !== 'button "Save"') throw new Error(`label ${pin.label}`);
    if (!pin.url.includes('token=redacted') || pin.url.includes('secret123')) throw new Error(`url not redacted: ${pin.url}`);
    if (!pin.evidence.network.some((r) => r.status === 500 && r.url === '/api/settings')) throw new Error('500 request not recorded');
    if (pin.evidence.console.some((c) => c.text.includes('eyJhbGci'))) throw new Error('token leaked into console evidence');
    if (!pin.evidence.steps.some((s) => s.label.includes('Save'))) throw new Error('click step missing');
    for (const s of pins.shots) {
      const res = await fetch(s.url);
      if (!res.ok) throw new Error(`shot ${s.role} answered ${res.status}`);
      const ext = (res.headers.get('content-type') ?? '').split('/')[1] ?? 'bin';
      fs.writeFileSync(path.join(OUT, `shot-${s.role}.${ext}`), Buffer.from(await res.arrayBuffer()));
    }
    if (pins.shots.length !== 2) throw new Error(`expected two screenshots, got ${pins.shots.length}`);

    // 7. The issue in KRNL OS shows where it was pinned.
    await tab.goto(url(`/w/${state.ids.workspaceId}/p/${projectId}/issues/${issueId}`));
    await settle();
    await tab.getByRole('region', { name: 'Pinned in dev mode' }).waitFor({ timeout: 15_000 });
    await tab.getByRole('region', { name: 'Pinned in dev mode' }).scrollIntoViewIfNeeded();
    await shot('devmode-7-issue');

    // 8. Back on the app, the pin shows on the button after a reload, still connected.
    await tab.goto(`${appOrigin}/settings#krnl`);
    await tab.getByRole('toolbar', { name: 'KRNL OS dev mode' }).getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });
    await tab.locator('krnl-devmode .mark').first().waitFor({ timeout: 15_000 });
    await shot('devmode-8-pin-on-page');

    // 9. The sites page.
    await tab.goto(url(`/w/${state.ids.workspaceId}/p/${projectId}/devmode`));
    await settle();
    await shot('devmode-9-sites');
    fs.writeFileSync(path.join(OUT, 'console.txt'), log.join('\n'));
  } finally {
    server.close();
  }
};
