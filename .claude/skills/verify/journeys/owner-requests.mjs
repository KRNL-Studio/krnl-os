import assert from 'node:assert/strict';
import { inboxOf } from './inbox-one.mjs';

// Use a disposable local runner. No provider or real device is involved.
export async function ownerRunner({ page, url, state, rpc, person }) {
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(state.url).hostname));
  const { workspaceId } = state.ids;
  const bea = await person('bea');
  const members = () => rpc('query', 'members:list', { workspaceId });
  const findBea = async () => (await members()).find((m) => m.member.name === 'Bea')?.member;
  if (!(await findBea())) {
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
    await bea.rpc('mutation', 'rooms:enter', { code: display });
  }
  const memberId = (await findBea())._id;
  await rpc('mutation', 'members:setAccess', {
    memberId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'edit' },
  });

  const device = page.viewportSize().width < 768 ? 'studio' : 'laptop';
  const host = 'codex@' + device;
  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: device });
  const poll = async () => {
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credential.key },
      body: JSON.stringify({ agent: host, action: 'runner_poll',
        args: { device, agents: [host], sealed: true, levels: true, authorize: true, platform: 'linux', kit: 'verify' } }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, 'local poll failed');
    return body.result.runs;
  };
  const revoke = () => rpc('mutation', 'keys:revoke', { keyId: credential.id });
  const findAgent = async () => (await members()).find((m) => m.member.name === host).member._id;
  return { bea, memberId, device, poll, findAgent, revoke };
}

export default async (ctx) => {
  const { page, state, rpc, url, settle, shot } = ctx;
  const { workspaceId } = state.ids;
  const { bea, memberId, device, poll, findAgent, revoke } = await ownerRunner(ctx);
  const waiting = bea.page.getByText(/Waiting for Verify Owner to send your request to/).last();
  const ask = async (text, file) => {
    const box = bea.page.getByRole('textbox', { name: 'Message #launch' });
    await box.fill('@codex');
    await bea.page.getByRole('option', { name: new RegExp(device, 'i') }).first().click();
    await box.press('End');
    await bea.page.keyboard.insertText(' ' + text);
    if (file) {
      await bea.page.locator('input[type=file][aria-label="Attach files"]').setInputFiles({
        name: file, mimeType: 'text/plain', buffer: Buffer.from('Venue and date confirmed.'),
      });
      await bea.page.getByRole('list', { name: 'Files to attach' }).getByText(file).waitFor();
    }
    await button(bea.page, 'Send').click();
    await waiting.waitFor();
    await bea.page.getByRole('button', { name: 'Withdraw', exact: true }).last().waitFor();
    const requests = await rpc('query', 'runRequests:list', { workspaceId });
    assert.equal(requests.filter((q) => q.prompt.includes(text)).length, 1);
  };
  const row = page.getByRole('grid', { name: 'Run requests' }).getByRole('row').filter({ hasText: 'Bea' });
  const button = (element, name) => element.getByRole('button', { name, exact: true });
  try {
    assert.equal((await poll()).length, 0);
    const agentId = await findAgent();
    const runs = async () => (await rpc('query', 'runs:list', { workspaceId })).filter((r) => r.run.agentId === agentId);
    await bea.page.goto(url(state.routes.chat));
    const text = 'Please summarise the launch plan.';
    const file = 'launch.txt';
    await ask(text, file);
    assert.equal((await runs()).length, 0);
    assert.equal((await poll()).length, 0);
    await bea.shot(device + '-waiting');
    await page.goto(url(state.routes.inbox));
    const { sheet, headline, row: asked, open } = inboxOf(ctx);
    const asks = /Bea asks for Codex/;
    await asked(asks).waitFor();
    await open(asks);
    assert.equal(await headline.innerText(), text);
    // Who asks, where it would run and with what, before anything starts.
    await sheet.getByText(new RegExp(`Codex would run on ${device} with your sign-in`)).waitFor();
    await button(sheet, 'Download ' + file).waitFor();
    await settle();
    await shot(device + '-inbox');
    // No asks for a reason first, and Back takes nothing with it.
    await button(sheet, 'No').click();
    await sheet.getByLabel(/^A reason for Bea/).fill('Not today');
    await button(sheet, 'Back').click();
    assert.equal((await runs()).length, 0);
    if (device === 'studio') await button(sheet, 'Start it').tap();
    else await page.keyboard.press('1');
    await asked(asks).waitFor({ state: 'hidden' });
    await waiting.waitFor({ state: 'hidden' });
    const queued = await runs();
    assert.equal(queued.length, 1);
    const { run } = queued[0];
    assert.equal(run.status, 'queued');
    assert.equal(run.requestedBy, memberId);
    assert.equal(run.sentBy, run.starterId);
    assert.equal(run.attribution, 'Asked by Bea, sent by Verify Owner');
    assert.ok((await poll()).some((r) => r.id === run._id && r.prompt.includes(run.attribution)));
    await ask('Please review the venue shortlist.');
    await page.goto(url(state.routes.agents + '?runs'));
    await button(row, 'Dismiss').waitFor();
    await settle();
    await shot(device + '-agents');
    await button(row, 'Dismiss').click();
    const dismiss = page.getByRole('dialog', { name: 'Dismiss this request?' });
    await button(dismiss, 'Dismiss').click();
    await dismiss.waitFor({ state: 'hidden' });
    await waiting.waitFor({ state: 'hidden' });
    await bea.page.goto(url(state.routes.inbox));
    await bea.page.getByText(/Verify Owner dismissed your request/).first().waitFor();
    await bea.shot(device + '-dismissed');
    assert.equal((await runs()).length, 1);

    const { issueId } = state.ids;
    await bea.rpc('mutation', 'issues:update', { issueId, assigneeId: agentId });
    await bea.page.goto(url(state.routes.issues + '/' + issueId));
    await waiting.waitFor();
    await bea.shot(device + '-issue');
    await button(bea.page, 'Withdraw').click();
    await waiting.waitFor({ state: 'hidden' });
    assert.equal((await rpc('query', 'runRequests:list', { workspaceId })).length, 0);
    assert.equal((await runs()).length, 1);
  } finally {
    await revoke();
  }
};
