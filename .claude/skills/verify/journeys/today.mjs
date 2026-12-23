// Today: an agent asks, hands in work and leaves a hand-off, and the person answers all of it from the first page.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mcpClient } from './mcp-client.mjs';

/** Things that wait on the person, made the way an agent on a device makes them. */
export async function seedToday({ url, state, rpc }, { asks = true } = {}) {
  const { workspaceId, projectId } = state.ids;
  const device = `atelier-${randomUUID().slice(0, 6)}`;
  const { key } = await rpc('mutation', 'keys:create', { workspaceId, label: device });
  const as = (agent) => async (action, args = {}) => {
    const res = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action, args }),
    });
    const body = await res.json();
    if (!res.ok || body.error) throw Error(`${action}: ${body.error?.message ?? res.status}`);
    return body.result;
  };
  const [codex, claude] = [`codex@${device}`, `claude-code@${device}`];
  await as(codex)('checkin');
  await as(claude)('checkin');
  const me = (await rpc('query', 'workspaces:get', { workspaceId })).me;
  const member = async (name) => (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === name).member._id;

  // One AI at work, on an issue with a name.
  const running = await rpc('mutation', 'issues:create', { projectId, title: 'Write the launch post' });
  const poll = () => as(claude)('runner_poll', { device, agents: [claude, codex], sealed: true, levels: true, authorize: true, platform: 'linux', kit: 'verify' });
  await poll();
  await rpc('mutation', 'issues:update', { issueId: running.id, assigneeId: await member(claude) });
  const queued = (await poll()).runs.at(-1);
  assert.ok(queued, 'assigning the issue queued a run');
  const nonce = randomUUID();
  const claim = await as(claude)('run_claim', { id: queued.id, device, runner: 'verify', hold: true, levels: true, authorize: true, nonce });
  assert.ok(claim.won, `the device did not win its run: ${JSON.stringify(claim)}`);
  await as(claude)('run_update', { id: queued.id, nonce, launch: true });

  if (!asks) return { codex, claude };
  await as(codex)('post', { project: projectId, kind: 'question', to: me.name, text: 'Is the launch still on Friday?' });
  const issue = await rpc('mutation', 'issues:create', { projectId, title: 'Sharper export pictures' });
  await rpc('mutation', 'workQueue:configure', {
    issueId: issue.id, workerId: await member(codex), dependsOn: [], reviewerId: me._id, budgetMinutes: 60, maxAttempts: 3,
  });
  await as(codex)('issue_update', { id: issue.id, claim: true });
  const { rows } = await as(codex)('work_queue', { project: projectId });
  await as(codex)('work_result', {
    id: issue.id,
    revision: rows.find((r) => r.issue._id === issue.id).issue.workQueue.revision,
    summary: 'Exports are drawn at twice the size. Checked on three screens.',
    pull_request: 'https://github.com/example/launch/pull/12',
    evidence_url: 'https://example.com/launch/12',
  });
  return { codex, claude, issue, question: 'Is the launch still on Friday?' };
}

export default async function today(ctx) {
  const { page, url, state, rpc, settle, shot } = ctx;
  const isPhone = page.viewportSize().width < 768;
  const { workspaceId } = state.ids;
  // The strip starts at six, so early in the morning there is no day to look back over. The page is somewhere it is noon.
  const west = new Date().getUTCHours() - 12;
  const clock = await page.context().newCDPSession(page);
  await clock.send('Emulation.setTimezoneOverride', { timezoneId: west ? `Etc/GMT${west > 0 ? '+' : ''}${west}` : 'Etc/GMT' });
  const { issue, question } = await seedToday(ctx);
  // An app the person connected asks before it deletes.
  const app = await mcpClient(ctx, 'Claude');
  const [old] = await app('issue_add', { project: state.ids.projectId, title: 'Old press list', not_duplicate: true });
  await app('delete_forever', { kind: 'issue', id: old.key, confirm: old.key });
  await page.goto(url(`/w/${workspaceId}`));
  await page.waitForURL(/\/today$/);
  await settle();
  const heading = page.getByRole('heading', { level: 1 });
  const list = page.getByRole('list', { name: 'Waiting on you' });
  const row = (words) => list.getByRole('listitem').filter({ hasText: words });
  await row(question).waitFor();
  const before = await count();
  assert.ok(before >= 2, 'the question and the review both wait');
  await shot('today');

  // The row says what goes, so it is allowed there.
  const asks = row('Claude wants to delete the issue “Old press list” forever');
  await asks.getByRole('button', { name: 'Allow once' }).click();
  await asks.waitFor({ state: 'hidden' });
  await page.getByText('Allowed, and done').waitFor();
  assert.equal((await rpc('query', 'issues:list', { projectId: state.ids.projectId })).rows.some((r) => r.issue._id === old.id), false);

  // The question is answered in the row, and the answer reaches the thread it came from.
  await row(question).getByRole('button', { name: 'Answer' }).click();
  const field = page.getByRole('textbox', { name: 'Your answer to Codex' });
  await field.fill('Yes, at nine.');
  await shot('today-answer');
  await field.press('Enter');
  // An answer to an AI starts it, so it asks first.
  await page.getByRole('dialog', { name: 'Start a run?' }).getByRole('button', { name: 'Send and start run' }).click();
  await row(question).waitFor({ state: 'hidden' });
  assert.equal(await count(), before - 2);
  const done = await rpc('query', 'inbox:list', { workspaceId, done: true });
  const asked = done.find((i) => i.n.kind === 'question' && i.n.preview?.includes(question));
  assert.ok(asked, 'the answered question is done');
  const thread = await rpc('query', 'messages:thread', { rootId: asked.threadId });
  assert.ok(thread.replies.some((r) => r.message.body === 'Yes, at nine.'), 'the answer is in the thread');

  // Undo brings it back.
  await page.getByRole('button', { name: 'Undo' }).click();
  await row(question).waitFor();
  await row(question).getByRole('button', { name: 'Tomorrow' }).click();
  await row(question).waitFor({ state: 'hidden' });

  // The review is sent back with words, or accepted in one press.
  const ready = row('Sharper export pictures is ready');
  await ready.getByRole('button', { name: 'Ask for a change' }).click();
  await page.getByRole('textbox', { name: 'What should change?' }).press('Escape');
  await ready.getByRole('button', { name: 'Looks right' }).click();
  await ready.waitFor({ state: 'hidden' });
  await page.getByText('Codex heard you: Looks right').waitFor();
  const job = (await rpc('query', 'issues:get', { issueId: issue.id })).issue.workQueue;
  assert.equal(job.state, 'accepted');

  // The rest go the same way, and the page says so.
  for (let left = await count(); left > 0; left--) {
    const first = list.getByRole('listitem').first();
    const later = first.getByRole('button', { name: 'Tomorrow' });
    if (!(await later.count())) break;
    await later.click();
    await page.waitForFunction((n) => document.querySelectorAll('.today-asks > li').length < n, Math.min(left, 3) + (left > 3 ? 1 : 0));
  }
  // Someone new is offered what to start with. Once it is hidden, their page is like everyone's.
  await page.getByRole('heading', { level: 1, name: /all yours/ }).waitFor();
  const first = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Hide', exact: true }) }).first();
  while (await first.count()) {
    const step = page.getByRole('group', { name: await first.locator('b').innerText(), exact: true });
    await step.getByRole('button', { name: 'Hide', exact: true }).click();
    await step.waitFor({ state: 'hidden' });
  }
  await page.getByRole('heading', { name: /^Nothing needs you/ }).waitFor();
  await settle();
  await shot('today-clear');
  const plain = (await page.locator(':root[data-art="off"]').count()) > 0;
  const lamps = await page.locator('.living-tag').allInnerTexts();
  if (plain) assert.equal(lamps.length, 0);
  else assert.ok(lamps.some((words) => words.includes('Claude Code') && (isPhone || words.includes('Write the launch post'))), `the cursor names a running AI and its issue: ${lamps}`);

  // Back through the day by keyboard and by hand, then to now again.
  const day = page.getByRole('slider', { name: /^Look back through / });
  await day.focus();
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('button', { name: 'Back to now' }).waitFor();
  const said = await day.getAttribute('aria-valuetext');
  assert.match(said, /^\d\d:\d\d, ./, 'the slider says the time and what happened');
  assert.ok(said.includes((await heading.innerText()).replace(/\.$/, '')), 'the page says the same thing as the slider');
  await shot('today-past');
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: /^Nothing needs you/ }).waitFor();
  assert.equal(await day.getAttribute('aria-valuetext'), 'Now');
  const box = await day.boundingBox();
  await page.mouse.move(box.x + 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.getByRole('button', { name: 'Back to now' }).waitFor();
  await page.mouse.move(box.x + box.width - 4, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.getByRole('heading', { name: /^Nothing needs you/ }).waitFor();

  async function count() {
    const words = ['Nothing', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
    const first = (await heading.innerText()).split(/\s/)[0];
    return words.includes(first) ? words.indexOf(first) : Number(first);
  }
}
