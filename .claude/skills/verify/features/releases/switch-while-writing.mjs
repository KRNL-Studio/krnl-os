// A write to one product that finishes after a switch to another leaves the other's log on screen, with
// anything typed there (KOB-43). The stand-in what changed? holds its answer to the write until after the switch.
// Needs the same certificate setup as link-errors.mjs (features/releases.md).
import https from 'node:https';
import fs from 'node:fs';
import { fixtureSecret } from '../../environment.mjs';
import { createStandin } from '../../../../../hub/tests/helpers/provision-standin.mjs';

const ORIGIN = process.env.ATLAS_VERIFY_WHAT_CHANGED_ORIGIN;
const key = fs.readFileSync(process.env.ATLAS_VERIFY_FIXTURE_KEY);
const cert = fs.readFileSync(process.env.ATLAS_VERIFY_WHAT_CHANGED_CA);

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  const sub = state.user.split('|')[1];
  const standin = createStandin({ origin: ORIGIN, krnlOrigin: new URL(state.url).origin, secrets: [fixtureSecret(ORIGIN)] });
  const personal = standin.personalId('verify.owner@example.com');
  standin.addWorkspace(personal, 'Verify workspace', [sub]);
  let release;
  const held = new Promise((r) => (release = r));
  let holding = false;
  const server = https.createServer({ key, cert }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      let command;
      try { command = JSON.parse(body.toString()).command; } catch {}
      const response = await standin.handle(new Request(`${ORIGIN}${req.url}`, { method: req.method, headers: req.headers, body }));
      const text = await response.text();
      if (command === 'entry.create' && !holding) { holding = true; await held; }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(text);
    });
  });
  await new Promise((r) => server.listen(Number(new URL(ORIGIN).port), '127.0.0.1', r));
  const check = (ok, m) => { if (!ok) throw new Error(m); };
  try {
    const a = await rpc('action', 'whatChanged:enable', { projectId, workspaceId: personal, slug: 'update-pls', name: 'Update pls' });
    const b = await rpc('action', 'whatChanged:enable', { projectId, workspaceId: personal, slug: 'usage-meter', name: 'Usage Meter' });
    await page.goto(url(`${state.routes.project}/releases?product=${a.productId}`));
    await settle();
    const box = page.getByRole('textbox', { name: 'Record a change' });
    await box.fill('Delayed Update pls change');
    await page.getByRole('button', { name: 'Record' }).click();
    // what changed? has saved it; its answer is held. Switch to Usage Meter and let its log load.
    // The product is picked in the header's "⋯" menu.
    await page.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Usage Meter', exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get('product') === b.productId);
    await settle();
    await box.waitFor();
    await box.fill('Unsent Usage Meter note');
    release();
    await page.waitForTimeout(4000);
    await shot('stale-reload-after-release');
    check(new URL(page.url()).searchParams.get('product') === b.productId, 'the address left Usage Meter');
    check(await box.isVisible(), 'Usage Meter went back to loading its log');
    check((await box.inputValue()) === 'Unsent Usage Meter note', 'the unsent note was lost');
    check(standin.calls.filter((c) => c.command === 'entry.create').length === 1, 'the delayed write was not sent once');
    console.error('stale reload journey ok');
  } finally {
    release();
    for (const p of (await rpc('query', 'whatChanged:status', { projectId })).products) await rpc('action', 'whatChanged:unlink', { projectId, productId: p.productId }).catch(() => {});
    await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  }
};
