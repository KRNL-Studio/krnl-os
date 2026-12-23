// KOB-147: ticking several members, keys, MCP connections and runs, and acting on them together with the shared
// selection bar. Each change is read back over /api, and a skipped one says why in the toast.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const here = import.meta.dirname;
const hub = path.resolve(here, '../../../../../hub');

export default async ({ page, url, state, settle, shot, rpc }) => {
  const stamp = Date.now().toString(36);
  const workspaceId = state.ids.workspaceId;
  const settings = (tab) => url(`${state.routes.settings}/${tab}`);
  const toast = (text) => page.locator('[data-sonner-toast]').filter({ hasText: text }).first();
  const bar = (label) => page.getByRole('toolbar', { name: label });
  const confirm = (title) => page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: title });
  const node = (script, ...args) => JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', script, ...args], { cwd: hub, encoding: 'utf8' }).trim().split('\n').at(-1));

  // A second person joins, as a member.
  const person = `Bulk Person ${stamp}`;
  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
  node(path.resolve(here, '../../as-person.mts'), state.url, person, 'mutation', 'rooms:enter', JSON.stringify({ code: display }));

  // Three device keys; an agent checks in on each of the first two.
  const keys = [];
  for (const n of ['a', 'b', 'c']) keys.push({ label: `Bulk ${n} ${stamp}`, ...(await rpc('mutation', 'keys:create', { workspaceId, label: `Bulk ${n} ${stamp}` })) });
  const names = [`bulka${stamp}@verify`, `bulkb${stamp}@verify`];
  for (const [i, agent] of names.entries()) {
    const r = await page.request.post(url('/api/agent'), { headers: { authorization: `Bearer ${keys[i].key}` }, data: { agent, action: 'checkin', args: {} } });
    if (!r.ok()) throw new Error(`checkin ${agent}: ${r.status()} ${await r.text()}`);
  }
  const members = async () => await rpc('query', 'members:list', { workspaceId });
  const idOf = async (name) => (await members()).find((m) => m.member.name === name)?.member._id;
  const [a, b, p] = [await idOf(names[0]), await idOf(names[1]), await idOf(person)];
  const roles = async () => new Map((await members()).map((m) => [m.member._id, m.member.role]));

  // Members: your own row has no box. A person and an agent become guests together; then making both admin makes
  // the person one and skips the agent, saying why.
  await page.goto(settings('members'));
  await settle();
  if (await page.getByRole('checkbox', { name: 'Select Verify Owner' }).count()) throw new Error('Your own row can be ticked');
  const tick = async (name) => {
    const box = page.getByRole('checkbox', { name: typeof name === 'string' ? `Select ${name}` : name, includeHidden: true });
    await box.waitFor({ state: 'attached' });
    const row = page.getByRole('row').filter({ has: box });
    if (await box.isVisible()) {
      await box.click();
    } else {
      await row.locator('[data-slot="row-menu"] button').click();
      await page.getByText('Select', { exact: true }).last().click();
      await page.locator('[role=menu], [role=dialog]').first().waitFor({ state: 'hidden' });
    }
  };
  await tick(person);
  await tick(names[0]);
  await bar('Selected members').getByText('2 selected').waitFor();
  await bar('Selected members').getByRole('button', { name: 'Role' }).click();
  await page.getByRole('menuitem', { name: 'Guest' }).click();
  await toast('2 members made guest').waitFor();
  if ((await roles()).get(a) !== 'guest' || (await roles()).get(p) !== 'guest') throw new Error('members:list: roles not changed');
  if (await bar('Selected members').count()) throw new Error('The bar stayed after the change');

  await tick(person);
  await tick(names[0]);
  await bar('Selected members').getByRole('button', { name: 'Role' }).click();
  await shot('bulk-members-role');
  await page.getByRole('menuitem', { name: 'Admin' }).click();
  await toast('1 member made admin').getByText(`Skipped ${names[0]}: Agents get access per room, not an admin role`).waitFor();
  if ((await roles()).get(p) !== 'admin' || (await roles()).get(a) !== 'guest') throw new Error('members:list: admin not as expected');
  await shot('bulk-members-skipped');

  // The person and the second agent are removed together.
  await tick(person);
  await tick(names[1]);
  await shot('bulk-members-chosen');
  await bar('Selected members').getByRole('button', { name: 'Remove' }).click();
  const removing = confirm('Remove 2 members from');
  await removing.getByRole('button', { name: 'Remove' }).click();
  await toast('2 members removed').waitFor();
  await removing.waitFor({ state: 'hidden' });
  if ((await idOf(names[1])) || (await idOf(person))) throw new Error('members:list: still there after Remove');

  // Esc stops choosing.
  await tick(names[0]);
  await bar('Selected members').waitFor();
  await page.keyboard.press('Escape');
  await bar('Selected members').waitFor({ state: 'hidden' });

  // Runs: three wait for a device; two are stopped together and the third goes on waiting.
  const runIds = [];
  for (const prompt of ['one', 'two', 'three']) runIds.push(await rpc('action', 'runs:start', { agentId: a, prompt: `Bulk ${prompt} ${stamp}` }));
  await page.goto(url(state.routes.agents + '?runs'));
  await settle();
  for (const prompt of ['one', 'two']) await tick(new RegExp(`^Select: ${names[0]}, Bulk ${prompt} ${stamp}`));
  await bar('Selected runs').getByText('2 selected').waitFor();
  await page.getByRole('checkbox', { name: new RegExp(`^Select: ${names[0]}, Bulk three ${stamp}`) }).waitFor();
  await shot('bulk-runs-chosen');
  await bar('Selected runs').getByRole('button', { name: 'Stop' }).click();
  await confirm('Stop 2 runs?').getByRole('button', { name: 'Stop' }).click();
  await toast('2 runs stopped').waitFor();
  const statuses = new Map((await rpc('query', 'runs:list', { workspaceId })).map((r) => [r.run._id, r.run.status]));
  if (statuses.get(runIds[0]) !== 'cancelled' || statuses.get(runIds[1]) !== 'cancelled' || statuses.get(runIds[2]) !== 'queued')
    throw new Error(`runs:list: ${JSON.stringify(runIds.map((id) => statuses.get(id)))}`);
  await rpc('mutation', 'runs:cancel', { runId: runIds[2] });

  // MCP connections: two clients connected the way a client does it, then revoked together.
  node(path.join(here, 'connect-mcp.mts'), state.url, workspaceId, `Bulk client 1 ${stamp}`, `Bulk client 2 ${stamp}`);
  await page.goto(url('/connections'));
  await settle();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Select connections' }).click();
  const clients = page.getByRole('checkbox', { name: new RegExp(`^Select Bulk client \\d ${stamp}`) });
  await clients.first().waitFor();
  if ((await clients.count()) !== 2) throw new Error(`MCP connections: ${await clients.count()} boxes`);
  await clients.nth(0).click();
  await clients.nth(1).click();
  await shot('bulk-connections-chosen');
  await page.getByRole('button', { name: 'Disconnect 2', exact: true }).click();
  await confirm('Disconnect 2 connections?').getByRole('button', { name: 'Disconnect' }).click();
  await toast('2 connections disconnected').waitFor();
  const listed = (await rpc('query', 'mcpOAuth:list', { paginationOpts: { numItems: 50, cursor: null } })).page.filter((c) => c.name.endsWith(stamp));
  if (listed.length !== 2 || !listed.every((c) => c.revoked)) throw new Error(`mcpOAuth:list: ${JSON.stringify(listed)}`);

  // Keys: the three revoked together; agents on them are cut off.
  await page.goto(settings('agents'));
  await settle();
  for (const k of keys) await tick(k.label);
  await bar('Selected keys').getByText('3 selected').waitFor();
  await shot('bulk-keys-chosen');
  await bar('Selected keys').getByRole('button', { name: 'Revoke' }).click();
  await confirm('Revoke 3 keys?').getByRole('button', { name: 'Revoke' }).click();
  await toast('3 keys revoked').waitFor();
  const revoked = (await rpc('query', 'keys:list', { workspaceId })).filter((k) => keys.some((m) => m.id === k._id));
  if (revoked.length !== 3 || !revoked.every((k) => k.revoked)) throw new Error(`keys:list: ${JSON.stringify(revoked)}`);
  const cut = await page.request.post(url('/api/agent'), { headers: { authorization: `Bearer ${keys[0].key}` }, data: { agent: names[0], action: 'checkin', args: {} } });
  if (cut.status() !== 401) throw new Error(`A revoked key still works: ${cut.status()}`);
  await shot('bulk-keys-revoked');
};
