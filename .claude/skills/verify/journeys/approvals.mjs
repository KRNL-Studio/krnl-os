// An app connected as Verify Owner changes issues, and asks before it deletes. The person answers in the Inbox, one
// question at a time, by hand and with the number keys.
import assert from 'node:assert/strict';
import { inboxOf } from './inbox-one.mjs';
import { mcpClient } from './mcp-client.mjs';

export default async function approvals(ctx) {
  const { page, state, url, rpc, settle, shot } = ctx;
  const { workspaceId, projectId } = state.ids;
  const tool = await mcpClient(ctx, 'Claude');
  const make = async title => {
    const [{ id, key }] = await tool('issue_add', { project: projectId, title, not_duplicate: true });
    return { id, key, title };
  };
  const waits = await make('Book the photographer');
  await tool('issue_comment', { id: waits.key, text: 'Two studios are free that week.' });
  const issues = [waits, await make('Old press list'), await make('Old guest list'), await make('Old menu')];
  const remove = ({ key }) => tool('delete_forever', { kind: 'issue', id: key, confirm: key });
  const there = async ({ id }) =>
    (await rpc('query', 'issues:list', { projectId })).rows.some(row => row.issue._id === id);

  const asked = [];
  for (const issue of issues.slice(0, 3)) asked.push(await remove(issue));
  assert.ok(asked.every(a => a.status === 'waiting' && a.request), JSON.stringify(asked));
  for (const issue of issues) assert.ok(await there(issue), issue.title + ' went before the answer');

  await page.goto(url(state.routes.inbox));
  await settle();
  const { list, sheet, headline, row, landed, open } = inboxOf(ctx);
  const phone = page.viewportSize().width < 768;
  const asks = issue => `Claude wants to delete the issue “${issue.title}” forever`;
  for (const issue of issues.slice(0, 3)) await row(asks(issue)).waitFor();
  assert.equal(await page.getByRole('heading', { name: /^Nothing needs you/ }).count(), 0);
  // The page never shows what the app sent as it sent it.
  for (const raw of ['delete_forever', 'expected_version', 'confirm']) assert.equal(await page.getByText(raw, { exact: false }).count(), 0, raw);
  await shot('approvals');

  // The row goes before the core has the answer, so this waits for it.
  const said = async i => (await tool('approval', { id: asked[i].request, seconds: 10 })).status;
  const answer = async (issue, name, key) => {
    await open(asks(issue));
    assert.equal(await headline.innerText(), asks(issue));
    await sheet.getByRole('link', { name: `${issue.key} ${issue.title}` }).waitFor();
    const button = sheet.getByRole('button', { name, exact: true });
    assert.equal(await button.getAttribute('aria-keyshortcuts'), key);
    if (phone) await button.tap();
    else if (key === '3') await button.click();
    else await page.keyboard.press(key);
    await row(asks(issue)).waitFor({ state: 'hidden' });
  };

  await open(asks(issues[0]));
  await shot('approval-one');
  await answer(issues[0], 'No', '3');
  assert.equal(await said(0), 'refused');
  assert.ok(await there(issues[0]));

  await answer(issues[1], 'Allow once', '1');
  await page.getByText('Allowed, and done').first().waitFor();
  assert.equal(await said(1), 'allowed');
  assert.equal(await there(issues[1]), false);
  const [{ setting }] = (await tool('permissions', {})).permissions.filter(p => p.group === 'delete');
  assert.equal(setting, 'ask');

  await answer(issues[2], 'Always allow this', '2');
  await landed();
  await page.getByRole('heading', { name: /^Nothing needs you/ }).waitFor();
  assert.equal(await list.count(), 0);
  assert.equal(await said(2), 'allowed');
  assert.equal(await there(issues[2]), false);
  assert.deepEqual(await rpc('query', 'approvals:list', { workspaceId }), []);
  await shot('approvals-clear');

  // Always: the next delete is not asked about.
  assert.notEqual((await remove(issues[3])).status, 'waiting');
  assert.equal(await there(issues[3]), false);

  // The change says which app made it, and for whom.
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/issues/${waits.id}`));
  await settle();
  await page.getByText('Two studios are free that week.').waitFor();
  const activity = page.getByRole('listitem');
  await activity.filter({ hasText: /Claude via Verify Owner\s*(created|made) /i }).first().waitFor();
  await activity.filter({ hasText: 'Two studios' }).getByText('Claude via Verify Owner').waitFor();
  await shot('approval-issue');
}
