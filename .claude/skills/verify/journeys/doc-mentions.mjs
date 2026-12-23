import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { inboxOf } from './inbox-one.mjs';

/* KOB-60: @mentions in a page. Typing @ in the body offers the people and agents who can read it, people
   first and agents apart; picking one puts a mention in the page. The person named gets one inbox item
   linking to the block, and a later edit that keeps it sends nothing more. Naming an agent starts no run:
   it finds the page in its inbox. An inbox item for a mention opens the page at its block.
   A second person (../as-person.mts, "Verify Partner") and a disposable device agent stand in; the
   agent's key stays in memory and is revoked at the end. No CLI or model is started.
   Run it with and without --phone. */

const skill = path.resolve(import.meta.dirname, '..');
const hub = path.resolve(skill, '../../../hub');

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(state.url).hostname));
  const phone = (page.viewportSize()?.width ?? 1280) < 768;
  const tag = phone ? '-phone' : '';
  const { workspaceId, projectId } = state.ids;
  const stamp = Date.now().toString(36);
  const partner = 'Verify Partner';
  const as = (kind, fn, args = {}) =>
    JSON.parse(
      execFileSync(process.execPath, ['--import', 'tsx', path.join(skill, 'as-person.mts'), state.url, partner, kind, fn, JSON.stringify(args)], {
        cwd: hub,
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
        .at(-1),
    );
  const own = `scribe${stamp}`;
  const device = `verify-${stamp}`;
  const host = `${own}@${device}`;
  const credential = await rpc('mutation', 'keys:create', { workspaceId, label: `Doc mentions ${stamp}` });
  const agent = async (action, args = {}) => {
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential.key}` },
      body: JSON.stringify({ agent: host, action, args }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, `${action} failed: ${body.error?.message ?? response.status}`);
    return body.result;
  };
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'page overflows the viewport');
  /** Polls `check` until it returns something truthy: the page saves on its own schedule, so wait for what it saved. */
  const until = async (check, what, ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await check();
      if (value) return value;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  const still = async (name) => {
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));
    await shot(name);
  };

  try {
    /* ---- the second person, the agent, and a long page to name them in */
    const ws = await rpc('query', 'workspaces:get', { workspaceId });
    const me = ws.me;
    if (!(await rpc('query', 'members:list', { workspaceId })).some((m) => m.member.name === partner)) {
      const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId, role: 'admin' });
      assert.equal(as('mutation', 'rooms:enter', { code: display }).ok, true, 'the partner could not join');
    }
    const members = await rpc('query', 'members:list', { workspaceId });
    const partnerId = members.find((m) => m.member.name === partner).member._id;
    await agent('runner_poll', { device, agents: [host], sealed: true, platform: 'linux', kit: 'verify-doc-mentions' });
    const agentId = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === host)?.member._id;
    assert.ok(agentId, 'the device agent did not join');
    const title = `Mentions ${stamp}`;
    const docId = await rpc('mutation', 'docs:create', { workspaceId, projectId, title });
    const filler = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of the venue notes.`).join('\n\n');
    // A new page gets its first content a moment after it is made, and takes no words before that.
    await until(() => agent('doc_read', { id: docId }).then(() => true, (e) => { if (!/being initialized/.test(e.message)) throw e; }), 'the new page');
    await agent('doc_write', { id: docId, markdown: filler, mode: 'append' });
    const blocks = async () => (await rpc('query', 'docs:get', { docId })).doc.blocks ?? [];
    const named = (bs) => bs.flatMap((b) => (Array.isArray(b.content) ? b.content : [])).filter((c) => c.type === 'mention');
    const partnerItems = () => as('query', 'inbox:list', { workspaceId }).filter((i) => i.n.kind === 'mention' && i.n.docId === docId);

    /* ---- typing @ offers people first, then agents apart */
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/docs/${docId}`));
    await settle();
    // The caret goes after the last paragraph, as a person puts it there: a tap just past its end.
    const last = page.getByRole('textbox', { name: 'Document content' }).getByText('Paragraph 40 of the venue notes.');
    const box = await last.boundingBox();
    await last.click({ position: { x: box.width - 2, y: box.height / 2 } });
    // The editor takes the click's caret on its own schedule, and an End pressed before that is undone by it. So press
    // End until the caret sits at the end of that paragraph, two frames running.
    const atEnd = () =>
      page.evaluate(
        () =>
          new Promise((done) =>
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                const s = getSelection();
                done(s?.focusNode?.textContent === 'Paragraph 40 of the venue notes.' && s.focusOffset === s.focusNode.textContent.length);
              }),
            ),
          ),
      );
    await until(async () => (await atEnd()) || (await page.keyboard.press('End'), false), 'the caret at the end of the last paragraph', 5_000);
    await page.keyboard.press('Enter');
    // A mention takes its preview from the first save. Finish the sentence before naming its recipient.
    await page.keyboard.type('Please review, and @scribe', { delay: 20 });
    const menu = page.locator('#bn-suggestion-menu');
    await menu.getByText('AIs', { exact: true }).waitFor();
    await menu.getByText(own, { exact: true }).waitFor();
    await menu.getByText(`On ${device}. Finds the page in its inbox. No run starts.`).waitFor();
    assert.equal(await menu.getByText('People', { exact: true }).count(), 0, 'no person is called scribe');
    await fits();
    await still(`doc-mentions-agents${tag}`);
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('today.');
    // Put the caret before "and" even if the line wraps on a phone.
    const beforeAnd = () => page.evaluate(() => {
      const cursor = window.getSelection();
      return cursor.anchorNode?.textContent.slice(cursor.anchorOffset).startsWith('and ');
    });
    await until(async () => (await beforeAnd()) || (await page.keyboard.press('ArrowLeft'), false), 'the caret before and');
    await page.keyboard.type('@Verify P', { delay: 20 });
    await menu.getByText('People', { exact: true }).waitFor();
    await menu.getByText(partner, { exact: true }).waitFor();
    await fits();
    await still(`doc-mentions-people${tag}`);
    await page.keyboard.press('Enter');
    await page.locator('[data-mention-id]', { hasText: `@${partner}` }).waitFor();

    /* ---- stored as mention nodes; the partner hears once, the agent finds it in its inbox, no run */
    await until(async () => named(await blocks()).length === 2, 'the page to save the typed paragraph');
    await settle();
    assert.deepEqual(named(await blocks()).map((m) => m.props.memberId), [partnerId, agentId], 'the mentions were not saved as nodes');
    const saved = (await rpc('query', 'docs:get', { docId })).doc.markdown.trim().split('\n\n');
    assert.equal(saved.at(-1), `Please review, [@${partner}](mention:${partnerId}) and [@${host}](mention:${agentId}) today.`, 'the page does not end with the typed paragraph');
    const [item, ...more] = partnerItems();
    assert.equal(more.length, 0, 'more than one item for one mention');
    assert.equal(item.n.title, title);
    assert.ok(item.n.blockId, 'the item does not name its block');
    assert.match(item.n.preview, new RegExp(`Please review, @${partner} and @${host} today\\.`));
    const waiting = (await agent('checkin', { doing: 'reading' })).waiting ?? [];
    assert.ok(waiting.some((w) => w.kind === 'mention' && w.docId === docId), 'the agent was not told');
    assert.equal((await rpc('query', 'runs:list', { workspaceId })).filter((r) => r.run.agentId === agentId).length, 0, 'naming an agent started a run');

    /* ---- a later edit that keeps the mentions sends nothing more; a reload still shows them */
    await page.keyboard.press('Control+End');
    await page.keyboard.type(' Thanks.', { delay: 20 });
    await until(async () => (await rpc('query', 'docs:get', { docId })).doc.markdown.trim().endsWith('Thanks.'), 'the page to save the edit');
    await settle();
    assert.equal(partnerItems().length, 1, 'an edit that kept the mention sent another item');
    await page.reload();
    await settle();
    await page.locator('[data-mention-id]', { hasText: `@${partner}` }).waitFor();
    await page.locator('[data-mention-id]', { hasText: `@${host}` }).waitFor();

    /* ---- the agent names Verify Owner; the inbox item opens the page at that block */
    await agent('doc_write', { id: docId, markdown: `Sign-off: [@${me.name}](mention:${me._id}) please. ${stamp}`, mode: 'append' });
    const mine = (await rpc('query', 'inbox:list', { workspaceId })).filter((i) => i.n.kind === 'mention' && i.n.docId === docId);
    assert.equal(mine.length, 1, 'Verify Owner was not told once');
    await page.goto(url(state.routes.inbox));
    await settle();
    // It is on the list. Then follow the mention to its block.
    const inbox = inboxOf({ page });
    await inbox.open(title);
    await inbox.sheet.getByRole('button', { name: 'Open the document' }).click();
    await page.waitForURL(new RegExp(`/docs/${docId}`));
    await settle();
    const target = page.locator(`[data-id="${mine[0].n.blockId}"]`).first();
    await target.waitFor();
    // Wait until the page has stopped there with the whole block in sight, below its bar and above the phone's.
    await page.waitForFunction(
      (id) => {
        const r = document.querySelector(`[data-id="${id}"]`)?.getBoundingClientRect();
        const header = document.querySelector('main .page-bar')?.getBoundingClientRect().bottom ?? 0;
        const tools = document.querySelector('.phone-bar')?.getBoundingClientRect().top || innerHeight;
        const at = `${Math.round(r?.top ?? -1)}`;
        const still = window.__blockAt === at;
        window.__blockAt = at;
        return still && !!r && r.top >= header && r.bottom <= tools;
      },
      mine[0].n.blockId,
      { timeout: 5000, polling: 250 },
    );
    await fits();
    await still(`doc-mentions-opened-at-block${tag}`);
    return { docId, partnerItem: item.n.blockId, ownerItem: mine[0].n.blockId };
  } finally {
    await rpc('mutation', 'keys:revoke', { keyId: credential.id });
  }
};
