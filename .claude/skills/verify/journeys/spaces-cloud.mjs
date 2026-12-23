// A person's spaces on KRNL Cloud, each on a server of its own. The control plane is played here, as docs/spaces.md has it: the
// list, the AIs it keeps and the calls it passes on. One space sleeps and one can be made slow. Run it alone.
import assert from 'node:assert/strict';
import { inboxOf } from './inbox-one.mjs';
import { mcpClient } from './mcp-client.mjs';
import { CLIENT, STUDIO, threeSpaces } from './spaces.mjs';

const ASLEEP = 'Acorn Press';

export default async function spacesCloud(ctx) {
  const { page, url, state, settle, shot, rpc } = ctx;
  const { own, studio, client } = await threeSpaces(ctx);
  await mcpClient(ctx, 'Cursor');
  const consent = { everywhere: true };
  await mcpClient({ ...ctx, rpc: (kind, fn, args) => rpc(kind, fn, fn === 'mcpOAuth:consent' ? { ...args, ...consent } : args) }, 'Claude');
  const mine = await rpc('query', 'mcpOAuth:list', { paginationOpts: { numItems: 50, cursor: null } });
  const claude = mine.page.find((g) => g.everywhere && g.name === 'Claude').id;

  const place = (id, name, kind, role, more = {}) => ({
    id: `00000000-0000-4000-8000-00000000000${id}`, name, kind, role, address: `https://space-${id}.krnl.test`, state: 'ready', here: false, count: null, ...more,
  });
  const at = { 2: studio.id, 3: client.id, 1: own };
  const spaces = [
    place(1, 'Verify', 'personal', 'owner', { here: true }),
    place(2, STUDIO, 'team', 'member'),
    place(3, CLIENT, 'shared', 'guest'),
    place(4, ASLEEP, 'team', 'member', { state: 'asleep', count: { unread: 3, waiting: 2, at: 1766400000 } }),
  ];
  const day = 86400;
  const ai = {
    id: 'cloud-claude', name: 'Claude', clientId: 'c', verifiedAs: 'Claude', host: 'claude.ai', scope: 'write',
    createdAt: Math.floor(Date.now() / 1000) - 9 * day, usedAt: Math.floor(Date.now() / 1000) - 7200, off: [], ended: false,
  };
  let slow;
  const passed = [];
  const ais = () => ({
    address: 'https://app.krnl.test/api/mcp', widen: `https://app.krnl.test/connect/mcp?space=${spaces[0].id}`, here: spaces[0].id, ais: [ai],
  });
  await page.route('**/api/rpc', async (route) => {
    const { calls } = route.request().postDataJSON();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const json = await response.json();
    json.results.forEach((r, i) => {
      if (calls[i].path === 'workspaces:get' && r.value) r.value.cloudPlan = 'solo';
      if (calls[i].path === 'mcpOAuth:list' && r.value) r.value.page = r.value.page.filter((g) => !g.everywhere);
    });
    return route.fulfill({ response, json });
  });
  await page.route('**/api/spaces**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/spaces') return route.fulfill({ json: { spaces } });
    if (path === '/api/spaces/ais') {
      const change = request.postDataJSON();
      if (change?.action === 'switch') ai.off = change.on ? ai.off.filter((s) => s !== change.space) : [...ai.off, change.space];
      if (change?.action === 'end') ai.ended = true;
      return route.fulfill({ json: ais() });
    }
    return route.fallback();
  });
  await page.route('**/api/spaces/*/rpc', async (route) => {
    const id = new URL(route.request().url()).pathname.split('/')[3];
    const { calls, about } = route.request().postDataJSON();
    const there = at[id.slice(-1)];
    passed.push(id.slice(-1));
    if (!there) return route.fulfill({ json: { state: 'asleep', sent: false } });
    if (slow === id.slice(-1)) await new Promise((done) => setTimeout(done, 3000));
    const results = [];
    for (const { kind, path, args } of calls) {
      const real = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === '$space' ? there : v === '$ai' ? claude : v]));
      if (about && 'connectionId' in args) real.workspaceId = there;
      try {
        results.push({ status: 'success', value: await rpc(kind, path, real) });
      } catch (error) {
        results.push({ status: 'error', errorMessage: String(error.message ?? error) });
      }
    }
    return route.fulfill({ json: { state: 'ready', results, closed: null } }).catch(() => {});
  });

  // The Inbox: each space in one list, the one that sleeps as a line of its own, and nothing sent to it.
  await page.goto(url(`/w/${own}/inbox`));
  await settle();
  const { row } = inboxOf(ctx);
  const asks = 'which date do we tell the printers?';
  await row(asks).waitFor();
  await row('Pick the shop sign').waitFor();
  await page.getByText('2 waiting on you, 3 new').waitFor();
  await shot('cloud-inbox');
  assert.ok(!passed.includes('4'), 'looking woke the space that sleeps');

  // Coming back to it shows what is known at once, and a slow space holds up nothing.
  slow = '2';
  const link = page.getByRole('link', { name: /^Inbox/ }).first();
  const away = page.getByRole('link', { name: /^(Projects|Your AIs|Issues|Docs)/ }).first();
  const took = [];
  for (let i = 0; i < 5; i++) {
    await away.click();
    await page.waitForURL((u) => !u.pathname.endsWith('/inbox'));
    await settle();
    await link.evaluate((el) => {
      window.shown = undefined;
      const from = () => {
        const start = performance.now();
        const look = () => {
          if (document.body.textContent.includes('Pick the shop sign')) window.shown = performance.now() - start;
          else requestAnimationFrame(look);
        };
        look();
      };
      el.addEventListener('click', from, { once: true, capture: true });
    });
    await link.click();
    await page.waitForFunction(() => window.shown !== undefined);
    took.push(Math.round(await page.evaluate(() => window.shown)));
  }
  console.log('the first rows of the joined Inbox, ms:', took.join(', '));
  slow = undefined;

  // The AI that the control plane keeps, with the same switches and settings.
  await page.goto(url(`/w/${own}/agents`));
  await settle();
  const details = page.getByRole('region', { name: 'Connection details' });
  await page.getByRole('group', { name: 'Connected AIs' }).getByRole('button', { name: /^Claude/ }).click();
  await details.getByText('Claude works in all your spaces.').waitFor();
  await details.getByText(/^In Verify, Claude can/).waitFor();
  await shot('cloud-ai');
  await details.getByRole('button', { name: new RegExp('^' + STUDIO) }).click();
  await details.getByRole('radiogroup', { name: 'Docs', exact: true }).getByRole('radio', { name: 'Ask me first' }).click();
  await page.getByText('Saved', { exact: true }).waitFor();
  const { groups } = await rpc('query', 'permissions:get', { connectionId: claude, workspaceId: studio.id });
  assert.equal(groups.find((g) => g.group === 'docs').setting, 'ask');
  await details.getByRole('button', { name: new RegExp('^' + ASLEEP) }).click();
  await details.getByText(`${ASLEEP} is asleep. Open it to change what Claude can do there.`).waitFor();
  await shot('cloud-ai-asleep');
  assert.ok(!passed.includes('4'));
  // It can still be switched off there: that is the control plane's own to keep.
  await details.getByRole('switch', { name: `Claude in ${ASLEEP}` }).click();
  await details.getByText(`Claude is switched off in ${ASLEEP}.`).waitFor();
  await details.getByText(new RegExp(`and not in ${ASLEEP}`)).waitFor();
  assert.deepEqual(ai.off, [spaces[3].id]);

  // The older one goes to the account's own page to be let in to the rest.
  await page.getByRole('group', { name: 'Connected AIs' }).getByRole('button', { name: /^Cursor/ }).click();
  const widen = details.getByRole('button', { name: 'Use it in all my spaces' });
  assert.match(await widen.getAttribute('href'), /^https:\/\/app\.krnl\.test\/connect\/mcp\?space=[^&]+&connection=\w+$/);
  await page.getByRole('button', { name: 'Connect another', exact: true }).click();
  await page.getByText(/app\.krnl\.test\/api\/mcp/).first().waitFor();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect.getTiming().iterations === Infinity));
  await shot('cloud-connect');
  await page.keyboard.press('Escape');

  await page.goto(url(`/w/${own}/projects`));
  await settle();
  await page.getByRole('heading', { name: ASLEEP }).waitFor();
  await shot('cloud-projects');
  assert.ok(state.ids);
}
