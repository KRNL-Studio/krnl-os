import assert from 'node:assert/strict';

/* A person tags an AI, it answers, and they talk on without tagging it again. The box says who will answer before anything
   is sent, the question about starting a run is asked once in the thread, and "People only" makes a reply that starts nothing. Its
   questions are answered from Today and the Inbox by the same rule. Its last words are its answer, and the working mark goes with
   them, before the run has closed. A stand-in runner takes each run and answers through the same calls a real one makes, an older
   kit's and a newer one's. No CLI or model is ever started, and its key is revoked at the end. Run it with and without --phone.
   TALK_THEME=plain takes the pictures in Plain, and --dark in Dark. Well under a minute. */
export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const { workspaceId, projectId } = state.ids;
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const device = `verify-${stamp}`;
  const name = `codex@${device}`;
  const phone = page.viewportSize().width < 768;
  /** Once what slides in has slid in. The working mark never ends, so it is not waited for. */
  const picture = async (n) => {
    await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))));
    await shot(`talk-${n}${phone ? '-phone' : ''}`);
  };
  const { id: keyId, key } = await rpc('mutation', 'keys:create', { workspaceId, label: `Talk ${stamp}` });
  const agent = async (action, args = {}) => {
    const response = await fetch(url('/api/agent'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ agent: name, action, args }),
    });
    const body = await response.json();
    assert.ok(response.ok && !body.error, `${action} failed: ${body.error?.message ?? response.status}`);
    return body.result;
  };
  const poll = () => agent('runner_poll', { device, agents: [name], sealed: true, levels: true, authorize: true, platform: 'linux', kit: 'verify-talk' });
  /** Takes the one run waiting, and starts it, as a runner that `reads` the AI's last words or as an older one. `answer` has the AI
      post in its thread and ends the run, `says` sends its last words, and `end` ends it. */
  const take = async (reads = false) => {
    const { runs } = await poll();
    assert.equal(runs.length, 1, `one run should be waiting, not ${runs.length}`);
    const nonce = crypto.randomUUID();
    const more = reads ? { run: true, answers: [name] } : {};
    const claim = await agent('run_claim', { id: runs[0].id, device, runner: 'stand-in', hold: true, levels: true, nonce, authorize: true, ...more });
    assert.equal(claim.won, true);
    assert.equal((await agent('run_update', { id: runs[0].id, nonce, launch: true })).launched, true);
    const end = () => agent('run_update', { id: runs[0].id, nonce, status: 'done', exit: 0, tail: 'Stand-in.', ...(claim.release ? { release: claim.release } : {}) });
    return {
      prompt: claim.run?.prompt,
      says: (text) => agent('run_update', { id: runs[0].id, nonce, answer: text }),
      end,
      answer: async (text, root) => {
        await agent('post', { reply_to: root, text });
        await end();
      },
    };
  };
  const started = async (channelId) => (await rpc('query', 'runs:list', { workspaceId })).filter((r) => r.run.channelId === channelId);
  const fits = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, 'the page overflows');
  /** How long after `act` the words are on screen, by the page's own clock. */
  const shownAfter = async (words, act) => {
    await page.evaluate((words) => {
      const from = { at: 0 };
      addEventListener('keydown', (e) => e.key === 'Enter' && (from.at = performance.now()), { capture: true });
      window.__shown = new Promise((done) => {
        const look = () => (document.body.textContent.includes(words) ? requestAnimationFrame(() => done(performance.now() - from.at)) : requestAnimationFrame(look));
        look();
      });
    }, words);
    await act();
    return Math.round(await page.evaluate(() => window.__shown));
  };

  const themeId = process.env.TALK_THEME;
  if (themeId) await rpc('mutation', 'appearance:setPersonal', { value: { themeId, mode: 'light', density: 'comfortable' } });

  try {
    await poll();
    const channelId = await rpc('mutation', 'channels:create', { workspaceId, projectId, name: `venue-${stamp}` });
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/chat/${channelId}`));
    await settle();

    // A tag asks first, as ever.
    const box = page.getByRole('textbox', { name: `Message #venue-${stamp}` });
    await box.click();
    await page.keyboard.type('@Codex');
    await page.getByRole('option', { name: new RegExp(device) })[phone ? 'tap' : 'click']();
    await page.keyboard.type('is the hall free on 14 May?');
    await page.keyboard.press('Enter');
    const ask = page.getByRole('dialog', { name: 'Start a run?' });
    await ask.waitFor();
    const first = await shownAfter('Codex is starting', () => page.keyboard.press('Enter'));
    await picture('starting');
    const one = await take();
    const channel = page.locator('.talk');
    await channel.getByText('Codex is working').waitFor();
    await picture('working');
    const [{ run }] = await started(channelId);
    await one.answer('Yes, it is free all day on 14 May.', run.threadId);

    // In its thread the box says who will answer. A plain reply goes to it, as typed, and is not asked about again.
    await channel.getByRole('button', { name: /^1 reply/ }).click();
    const thread = page.locator('.thread, .thread-sheet');
    const reply = thread.getByRole('textbox', { name: 'Reply in thread' });
    await thread.getByText('Codex will answer').waitFor();
    await picture('will-answer');
    await reply.click();
    await page.keyboard.type('And in June?');
    const second = await shownAfter('Codex is starting', () => page.keyboard.press('Enter'));
    await thread.getByText('Codex is starting').waitFor();
    assert.equal(await ask.count(), 0, 'asked again in the same thread');
    await settle();
    const two = await take(true);
    await thread.getByText('Codex is working').waitFor();
    await fits();
    await picture('thread-working');
    const said = await rpc('query', 'messages:thread', { rootId: run.threadId });
    assert.equal(said.replies.at(-1).message.body, 'And in June?', 'the words were changed');
    assert.deepEqual(said.replies.at(-1).message.mentions, [], 'a tag was hidden in the message');
    // It has the thread in hand, so it need not look it up, and what it says last is its answer. The mark goes with that: the
    // run itself is still closing.
    assert.match(two.prompt, /Yes, it is free all day on 14 May\./, 'the thread was not handed over');
    assert.match(two.prompt, /Do not call checkin first/);
    await two.says('June is free too, apart from the 21st.');
    await thread.locator('[data-message]').getByText('June is free too').waitFor();
    await page.getByText('Codex is working').first().waitFor({ state: 'hidden' });
    const closing = (await started(channelId)).find((r) => r.run.status === 'running');
    assert.ok(closing?.run.answeredAt, 'the run had ended already');
    await picture('answered');
    await two.end();
    await settle();
    assert.equal((await started(channelId)).filter((r) => r.run.status === 'done').length, 2);
    const replies = (await rpc('query', 'messages:thread', { rootId: run.threadId })).replies.map((r) => r.message.body);
    assert.deepEqual(replies.slice(-2), ['And in June?', 'June is free too, apart from the 21st.'], 'its answer came more than once');

    // Turned off, a reply is a note for people. It stays off, and starts nothing.
    await thread.getByRole('button', { name: 'People only' }).click();
    await thread.getByText('For people only').waitFor();
    await reply.click();
    await page.keyboard.type('Bea, which do you like better?');
    await page.keyboard.press('Enter');
    await thread.locator('[data-message]').getByText('Bea, which do you like better?').waitFor();
    await settle();
    await picture('people-only');
    await page.reload();
    await settle();
    await thread.getByText('For people only').waitFor();
    assert.equal((await rpc('query', 'messages:thread', { rootId: run.threadId })).replies.at(-1).message.body, 'Bea, which do you like better?');
    assert.equal((await started(channelId)).length, 2, 'a note for people started a run');

    // An AI's question is answered from Today and from the Inbox the same way: the box says who will answer, and asks first.
    const asks = (text) => agent('post', { project: projectId, channel: `venue-${stamp}`, kind: 'question', to: 'Verify Owner', text });
    const [hold, tables] = [`Shall I hold hall ${stamp.slice(-3)}?`, `Shall I add tables in hall ${stamp.slice(-3)}?`];
    await asks(hold);
    await page.goto(url(state.routes.inbox.replace(/inbox$/, 'today')));
    await settle();
    const row = page.locator('.today-asks > li').filter({ hasText: hold });
    await row.getByRole('button', { name: 'Answer', exact: true }).click();
    await row.getByText('Codex will answer').waitFor();
    await picture('today');
    await page.keyboard.type('Yes, hold it.');
    await page.keyboard.press('Enter');
    await ask.waitFor();
    await ask.getByRole('button', { name: 'Send and start run' }).click();
    await row.waitFor({ state: 'hidden' });
    await settle();
    assert.equal((await started(channelId)).length, 3, 'the answer from Today did not reach the AI');
    const three = await take();
    const held = (await started(channelId)).find((r) => r.run.status === 'running').run.threadId;
    await three.answer('Held.', held);

    await asks(tables);
    await page.goto(url(state.routes.inbox));
    await settle();
    await page.getByRole('grid', { name: 'Open inbox items' }).getByRole('row').filter({ hasText: tables }).first().click();
    const sheet = page.locator('.inbox-sheet:not([data-flying])');
    await sheet.getByText('Codex will answer').waitFor();
    await fits();
    await picture('inbox');
    await sheet.getByRole('button', { name: 'Yes', exact: true }).click();
    await ask.waitFor();
    await ask.getByRole('button', { name: 'Back to message' }).click();
    await ask.waitFor({ state: 'hidden' });
    await settle();
    assert.equal((await started(channelId)).length, 3, 'a run started that was not agreed to');
    await sheet.getByRole('button', { name: 'Yes', exact: true }).click();
    await ask.getByRole('button', { name: 'Send and start run' }).click();
    await ask.waitFor({ state: 'hidden' });
    await settle();
    assert.equal((await started(channelId)).length, 4, 'the answer from the Inbox did not reach the AI');
    console.log(`TALK "Codex is starting" shown ${first} ms after the tag was sent, ${second} ms after the reply`);
  } finally {
    const mine = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === name);
    await rpc('mutation', 'keys:revoke', { keyId });
    // Out of the @ list, which shows only so many, so the walk can run again.
    if (mine) await rpc('mutation', 'members:remove', { memberId: mine.member._id });
    if (themeId) await rpc('mutation', 'appearance:setPersonal', { value: null });
  }
};
