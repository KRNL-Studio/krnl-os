// KOB-142: an agent enables releases over the agent API as its device's owner, the Releases page shows the product,
// and the agent unlinks it again. A stand-in what changed? answers over HTTPS, as in features/releases/enable.mjs.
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
        const request = new Request(`${ORIGIN}${req.url}`, { method: req.method, headers: req.headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks) });
        const response = await standin.handle(request);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(await response.text());
      } catch {
        req.socket.destroy();
      }
    });
  });
  return new Promise((resolve) => server.listen(PORT, '127.0.0.1', () => resolve(server)));
}

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  const sub = state.user.split('|')[1];
  const standin = createStandin({ origin: ORIGIN, krnlOrigin: new URL(state.url).origin, secrets: [fixtureSecret(ORIGIN)] });
  const personal = standin.personalId(EMAIL);
  standin.addWorkspace(personal, 'Verify workspace', [sub]);
  const stamp = Date.now().toString(36);
  const { key: apiKey } = await rpc('mutation', 'keys:create', { workspaceId: state.ids.workspaceId, label: 'Verify device' });
  const agent = async (action, args) => {
    const r = await page.request.post(url('/api/agent'), { headers: { authorization: `Bearer ${apiKey}` }, data: { agent: `codex-${stamp}@verify`, action, args } });
    const body = await r.json();
    if (!r.ok()) throw new Error(`${action}: ${JSON.stringify(body)}`);
    return body.result ?? body;
  };
  const server = await serve(standin);
  try {
    for (const p of (await rpc('query', 'whatChanged:status', { projectId })).products) await rpc('action', 'whatChanged:unlink', { projectId, productId: p.productId });
    await agent('checkin', {});
    const before = await agent('release_status', { project: 'Launch' });
    if (!before.canEnable || before.role !== 'editor') throw new Error(`release_status: ${JSON.stringify(before)}`);
    const workspaces = await agent('release_products', { project: 'Launch' });
    if (workspaces[0]?.id !== personal) throw new Error(`release_products: ${JSON.stringify(workspaces)}`);
    const slug = `agent-${stamp}`;
    const made = await agent('release_enable', { project: 'Launch', workspace: personal, slug, name: 'Agent changelog' });
    if (made.slug !== slug) throw new Error(`release_enable: ${JSON.stringify(made)}`);
    const enable = standin.calls.filter((c) => c.command === 'product.enable').at(-1);
    if (enable?.identity?.sub !== sub) throw new Error('what changed? was not asked in the device owner\'s name');

    await page.goto(url(`${state.routes.project}/releases`));
    await settle();
    await page.getByText('Agent changelog').first().waitFor();
    await shot('agent-enabled-releases');
    const linked = await rpc('query', 'whatChanged:status', { projectId });
    if (!linked.products.some((p) => p.productId === made.product)) throw new Error('not linked');

    const drafts = await agent('release_drafts', { project: 'Launch' });
    if (!Array.isArray(drafts.changes) || !Array.isArray(drafts.releases)) throw new Error(`release_drafts: ${JSON.stringify(drafts)}`);
    const gone = await agent('release_unlink', { project: 'Launch' });
    if (!gone.revoked) throw new Error(`release_unlink: ${JSON.stringify(gone)}`);
    await page.reload();
    await settle();
    await page.getByRole('button', { name: 'Enable releases' }).first().waitFor();
    await shot('agent-unlinked-releases');
    if ((await rpc('query', 'whatChanged:status', { projectId })).linked) throw new Error('still linked');
  } finally {
    await new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  }
};
