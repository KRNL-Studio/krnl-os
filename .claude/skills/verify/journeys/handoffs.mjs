// The local OAuth client leaves a note. The person follows it in Inbox and records the outcome.
import assert from 'node:assert/strict';
import { inboxOf } from './inbox-one.mjs';
import { mcpClient } from './mcp-client.mjs';
import { ownerRunner } from './owner-requests.mjs';

const ASKED = /Bea asks for Codex/;

export default async function handoffs(ctx) {
  const { bea, poll, findAgent, revoke } = await ownerRunner(ctx);
  try {
    await poll();
    const { workspaceId, issueId } = ctx.state.ids;
    await bea.rpc('mutation', 'issues:update', { issueId, assigneeId: await findAgent() });
    const request = (await bea.rpc('query', 'runRequests:list', { workspaceId })).find(q => q.issueId === issueId);
    assert.ok(request?.mine);
    await checkInbox(ctx);
    await bea.rpc('mutation', 'runRequests:decide', { requestId: request._id, decision: 'withdraw' });
    await ctx.page.getByRole('heading', { name: /^Nothing needs you/ }).waitFor();
  } finally {
    await revoke();
  }
}

async function checkInbox(ctx) {
  const { page, state, url, settle, shot } = ctx;
  const { projectId, issueId, docId } = state.ids;
  const tool = await mcpClient(ctx, 'Proofreader');
  const doing = 'Check the launch copy';
  const note = await tool('handoff_write', {
    project: projectId, doing, state: 'The first proof is ready. The launch date still needs checking.',
    next: 'Confirm the date against the launch plan and update the checklist.', links: [docId, issueId], to: 'person',
  });
  if (!(await tool('brief', {})).includes(note.id)) throw Error('Open hand-off not in brief');
  await page.goto(url(state.routes.inbox));
  await settle();
  const { sheet, headline, row, landed, open } = inboxOf(ctx);
  await row(doing).waitFor();
  await row(ASKED).waitFor();
  assert.ok((await row(ASKED).boundingBox()).y < (await row(doing).boundingBox()).y);
  assert.equal(await page.getByRole('heading', { name: /^Nothing needs you/ }).count(), 0);
  await shot('handoffs');
  await open(doing);
  assert.equal(await headline.innerText(), doing);
  await sheet.getByText(note.next).waitFor();
  if (await sheet.getByRole('link', { name: 'Launch plan' }).getAttribute('href') !== state.routes.doc)
    throw Error('Wrong page link');
  await shot('handoff-detail');
  // What is typed is kept while the person looks at something else.
  const outcome = sheet.getByLabel('What came of it?');
  await outcome.fill('Date checked and checklist updated.');
  await open(ASKED);
  await open(doing);
  assert.equal(await outcome.inputValue(), 'Date checked and checklist updated.');
  await sheet.getByRole('button', { name: 'Close hand-off' }).click();
  await page.getByText('Hand-off closed').waitFor();
  await landed();
  await row(doing).waitFor({ state: 'hidden' });
  await row(ASKED).waitFor();
  assert.equal(await page.getByRole('heading', { name: /^Nothing needs you/ }).count(), 0);
  if ((await tool('brief', {})).includes(note.id)) throw Error('Closed hand-off still in brief');
}
