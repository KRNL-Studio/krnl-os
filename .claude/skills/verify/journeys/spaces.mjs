// Verify Owner has a space of their own, a team's, and one project that a client shared. One Inbox shows what waits in all three
// and answers it where it was asked. Their projects are in the sidebar and on Projects, space by space.
import assert from 'node:assert/strict';
import { inboxOf } from './inbox-one.mjs';
import { mcpClient } from './mcp-client.mjs';

export const STUDIO = 'Harbour & Fennel Design Studio';
export const CLIENT = 'Northwind';
const LONG = 'Brand, signs and all that people see from the street';

/** Makes the two other spaces and says what waits there. Bea owns both. */
export async function threeSpaces({ rpc, state, person }) {
  const bea = await person('bea');
  const letIn = async (workspaceId, how) => {
    const { display } = await bea.rpc('mutation', 'rooms:createCode', { workspaceId, ...how });
    await rpc('mutation', 'rooms:enter', { code: display });
    return rpc('query', 'workspaces:get', { workspaceId });
  };
  const make = async (name, projects) => {
    const id = await bea.rpc('mutation', 'workspaces:create', { name });
    const ids = [];
    for (const name of projects) ids.push(await bea.rpc('mutation', 'projects:create', { workspaceId: id, name }));
    return { id, projects: ids };
  };
  const studio = await make(STUDIO, ['Website', 'Launch film', 'Annual report']);
  const client = await make(CLIENT, ['Brand', 'Payroll']);
  const there = await letIn(studio.id, { role: 'member' });
  const shared = await letIn(client.id, { role: 'guest', projectId: client.projects[0] });
  const me = there.me._id;
  const general = there.channels.find((c) => !c.projectId);
  const say = (body, more = {}) => bea.rpc('mutation', 'messages:send', { channelId: general._id, body, ...more });
  await say('The printers can hold a slot on the 12th or the 19th.');
  await say(`<@${me}> which date do we tell the printers?`, { needsReply: true });
  await bea.rpc('mutation', 'issues:create', { projectId: studio.projects[0], title: 'Check the opening page on a phone', status: 'todo', assigneeId: me });
  await bea.rpc('mutation', 'issues:create', { projectId: client.projects[0], title: 'Pick the shop sign', status: 'todo', assigneeId: shared.me._id });
  await bea.rpc('mutation', 'issues:create', { projectId: client.projects[1], title: 'Salaries for January', status: 'todo' });
  return { bea, own: state.ids.workspaceId, studio, client, general };
}

export default async function spaces(ctx) {
  const { page, url, state, settle, shot, rpc } = ctx;
  const phone = page.viewportSize().width < 768;
  const { bea, own, studio, client, general } = await threeSpaces(ctx);
  const tool = await mcpClient(ctx, 'Claude');
  const [{ key }] = await tool('issue_add', { project: state.ids.projectId, title: 'Old press list', not_duplicate: true });
  await tool('delete_forever', { kind: 'issue', id: key, confirm: key });

  await page.goto(url(`/w/${own}/inbox`));
  await settle();
  const { list, sheet, headline, row, landed, open } = inboxOf(ctx);
  const asks = 'which date do we tell the printers?';
  await row(asks).waitFor();
  await row('Old press list').waitFor();
  // Each row says which space it is in, the open one too.
  await row(asks).getByText(STUDIO).waitFor();
  await row('Pick the shop sign').getByText(`Brand in ${CLIENT}`).waitFor();
  await row('Old press list').getByText('Launch in Verify').waitFor();
  // A project with a long name is cut short. The space it is in can still be read.
  await bea.rpc('mutation', 'projects:update', { projectId: client.projects[0], name: LONG });
  await row('Pick the shop sign').getByText(LONG, { exact: true }).waitFor();
  const cut = (title, text) => row(title).getByText(text, { exact: true }).evaluate((e) => e.scrollWidth > e.clientWidth);
  assert.deepEqual([await cut('Pick the shop sign', LONG), await cut('Pick the shop sign', CLIENT)], [true, false]);
  // Nor does a space with a long name take the room of a short place.
  assert.equal(await cut(asks, '#general'), false);
  await shot('spaces-inbox');

  // The answer is given here and lands there.
  await open(asks);
  await sheet.getByText('The printers can hold a slot').waitFor();
  await shot('spaces-question');
  const box = sheet.getByRole('textbox');
  await box.fill('The 19th, please.');
  await sheet.getByRole('button', { name: /^(Send|Answer|Reply)/ }).first().click();
  await row(asks).waitFor({ state: 'hidden' });
  await landed();
  const said = (await bea.rpc('query', 'messages:list', { channelId: general._id, paginationOpts: { numItems: 20, cursor: null } })).page;
  const thread = await bea.rpc('query', 'messages:thread', { rootId: said.find((m) => m.message.body.includes(asks)).message._id });
  assert.ok(JSON.stringify(thread).includes('The 19th, please.'), 'the answer did not land in the studio');

  // What is done with there is done there, and nothing else is touched.
  const waiting = async (workspaceId) => (await rpc('query', 'inbox:list', { workspaceId, done: false })).length;
  assert.deepEqual([await waiting(studio.id), await waiting(client.id)], [1, 1]);
  await open('Pick the shop sign');
  await shot('spaces-issue');
  await sheet.getByRole('button', { name: /^Done/ }).click();
  await row('Pick the shop sign').waitFor({ state: 'hidden' });
  await landed();
  await assertEventually(async () => (await waiting(client.id)) === 0);
  assert.equal(await waiting(studio.id), 1);

  if (!phone) {
    const rail = page.getByRole('navigation', { name: 'Workspace' });
    await rail.getByRole('link', { name: /Website/ }).first().waitFor();
    assert.equal(await rail.getByRole('link', { name: /Payroll/ }).count(), 0);
  }
  await page.goto(url(`/w/${own}/projects`));
  await settle();
  for (const name of [STUDIO, CLIENT]) await page.getByRole('heading', { name }).waitFor();
  await page.getByRole('link', { name: /Brand/ }).first().waitFor();
  assert.equal(await page.getByText('Payroll').count(), 0, 'a project that was not shared is named');
  await shot('spaces-projects');
  await page.getByRole('link', { name: /Website/ }).last().click();
  await page.waitForURL(`**/w/${studio.id}/p/**`);
  await settle();
  await shot('spaces-project-there');
}

async function assertEventually(check, tries = 50) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error('It did not come to that in time');
}
