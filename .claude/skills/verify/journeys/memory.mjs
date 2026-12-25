import assert from 'node:assert/strict';
import { mcpClient } from './mcp-client.mjs';

/* About me and Decisions, by a person and by an AI connected as them. A line is written, changed under the caret by the AI, kept through
   a lost connection and a slow refusal, and shared with a teammate, who sees it and then does not. An AI that has to ask first is answered on the page.
   A decision is written, changed and struck through, and the AI reads both. It leaves both pages as it found them.
   Run it with and without --phone. */
export default async ({ page, url, state, settle, shot, rpc, person }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const { workspaceId, projectId } = state.ids;
  const run = Date.now().toString(36);
  const about = () => rpc('query', 'aboutMe:get', {});
  const before = await about();
  const app = await mcpClient({ url, rpc, state }, 'Claude');
  const change = (args) => rpc('mutation', 'aboutMe:change', args);
  const at = async (text) => (await about()).lines.findIndex((l) => l.text === text);
  const field = (n) => page.getByRole('textbox', { name: `Line ${n + 1}`, exact: true });
  const fresh = page.getByRole('textbox', { name: 'A new line' });
  const again = page.getByRole('list', { name: 'About me' }).getByRole('button', { name: 'Try again' });
  const decided = async () => (await rpc('query', 'decisions:list', { workspaceId, projectId, replaced: true })).decisions;
  try {
    if (before.mode !== 'write') await rpc('mutation', 'aboutMe:setMode', { mode: 'write' });
    await page.goto(url(`/w/${workspaceId}/about`));
    await settle();

    /* ---- one line after another, with the keyboard */
    const works = `I work in the mornings ${run}`;
    await fresh.fill(works);
    await fresh.press('Enter');
    assert.ok(await fresh.evaluate((el) => el === document.activeElement && !el.value), 'the caret waits in an empty line');
    await fresh.fill(`Prices are in pounds ${run}`);
    await fresh.press('Enter');
    // A line shows at once. It can be written in when the core has it.
    await page.waitForFunction((n) => {
      const lines = [...document.querySelectorAll('ol[aria-label="About me"] textarea')];
      return lines.length === n && lines.every((l) => !l.readOnly);
    }, before.lines.length + 3);
    const first = await at(works);
    assert.ok(first >= 0, 'the line is saved');

    /* ---- the AI writes one, and it says so */
    await app('about_me_write', { change: 'add', text: `Likes short answers ${run}` });
    await page.getByText('Claude wrote this for you just now').first().waitFor();
    await shot('about-me');

    /* ---- the AI changes the very line being written in */
    const mine = field(first);
    await mine.click();
    await mine.evaluate((el) => el.setSelectionRange(el.value.length, el.value.length));
    await page.keyboard.type(' and rest');
    await app('about_me_write', { change: 'replace', line: (await about()).lines[first].id, text: `Works from seven ${run}` });
    await page.getByText('This line changed while you were writing in it').waitFor();
    await page.keyboard.type(' at noon');
    assert.equal(await mine.inputValue(), `${works} and rest at noon`);
    assert.ok(await mine.evaluate((el) => el === document.activeElement), 'the caret is where it was');
    await shot('about-me-both-writing');
    const answered = page.waitForResponse((r) => r.ok() && r.request().postData()?.includes('aboutMe:change'));
    await mine.press('Enter');
    await answered;
    await page.waitForFunction(() => !document.body.textContent.includes('changed while you were writing'));
    assert.equal((await about()).lines[first].text, `${works} and rest at noon`);

    /* ---- no network: the words stay, and are saved when it is back */
    await page.context().setOffline(true);
    await mine.fill(`${works}, mostly`);
    await mine.press('Enter');
    await again.waitFor();
    assert.equal(await mine.inputValue(), `${works}, mostly`);
    await shot('about-me-offline');
    await page.context().setOffline(false);
    await again.click();
    await again.waitFor({ state: 'detached' });
    assert.equal((await about()).lines[first].text, `${works}, mostly`);

    /* ---- the core is slow, and refuses once the person has gone to another page: the words are there when they are back */
    let writes = await holdWrites(page);
    await mine.fill(`${works}, always`);
    await mine.press('Enter');
    await fresh.fill(`Reads maps ${run}`);
    await fresh.press('Enter');
    await page.getByRole('link', { name: 'Docs', exact: true }).or(page.getByRole('button', { name: 'Back to list' })).first().click();
    await page.waitForURL(/\/docs$/);
    await writes.refuse();
    await page.getByRole('link', { name: /^About me/ }).first().click();
    await again.nth(1).waitFor();
    assert.equal(await mine.inputValue(), `${works}, always`);
    assert.equal(await fresh.inputValue(), `Reads maps ${run}`);
    await shot('about-me-refused');
    await writes.pass();
    await again.nth(1).click();
    await again.nth(1).waitFor({ state: 'detached' });
    await again.click();
    await again.waitFor({ state: 'detached' });
    assert.equal((await about()).lines[first].text, `${works}, always`);
    assert.ok((await at(`Reads maps ${run}`)) > first, 'and so is the new line');

    /* ---- a new line is refused while the next one is being typed: neither is lost, and the caret stays */
    writes = await holdWrites(page);
    await fresh.fill(`Cycles to work ${run}`);
    await fresh.press('Enter');
    await page.keyboard.type('Has two');
    await writes.refuse();
    await page.getByText(`“Cycles to work ${run}” is not saved.`).waitFor();
    await page.keyboard.type(` cats ${run}`);
    assert.equal(await fresh.inputValue(), `Has two cats ${run}`);
    await shot('about-me-one-refused');
    await writes.pass();
    await page.keyboard.press('Enter');
    // Until the core has it, a new line cannot be written in.
    await page.waitForFunction((text) => {
      const last = document.querySelector('ol[aria-label="About me"] li:nth-last-child(2) textarea');
      return last.value === text && !last.readOnly;
    }, `Has two cats ${run}`);
    await again.waitFor({ state: 'detached' });
    assert.deepEqual((await about()).lines.slice(-2).map((l) => l.text), [`Cycles to work ${run}`, `Has two cats ${run}`]);

    /* ---- an AI that asks first */
    await page.getByRole('button', { name: /can read this/ }).click();
    await page.getByRole('radio', { name: 'Ask first' }).or(page.getByRole('button', { name: 'Ask first' })).first().click();
    await page.getByText('They ask you before anything changes.').waitFor();
    await app('about_me_write', { change: 'add', text: `Away on the 24th ${run}` });
    const ask = page.getByRole('region', { name: 'Waiting for you' }).getByRole('article').filter({ hasText: run });
    await ask.waitFor();
    assert.equal(await at(`Away on the 24th ${run}`), -1, 'nothing is written before the answer');
    await shot('about-me-asks');
    await ask.getByRole('button', { name: 'Approve' }).click();
    await ask.waitFor({ state: 'detached' });
    await page.waitForFunction((text) => [...document.querySelectorAll('ol[aria-label="About me"] textarea')].some((t) => t.value === text), `Away on the 24th ${run}`);

    /* ---- a teammate reads it only while it is shared */
    const partner = await person('memory' + run.replace(/\d/g, (n) => 'abcdefghij'[n]));
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
    await partner.rpc('mutation', 'rooms:enter', { code: display });
    const me = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === 'Verify Owner').member._id;
    const theirs = () => partner.rpc('query', 'aboutMe:ofMember', { memberId: me });
    assert.equal(await theirs(), null, 'private until it is shared');
    const verify = page.getByRole('switch', { name: /Verify/ });
    await verify.click();
    await page.getByRole('button', { name: /the members of Verify can read this/ }).waitFor();
    assert.ok((await theirs()).lines.some((l) => l.text.includes(run)));
    await verify.click();
    await page.getByRole('button', { name: /Only you and your AIs can read this/ }).waitFor();
    assert.equal(await theirs(), null, 'private again at once');

    /* ---- and it is all in the history, with a way back */
    await page.getByRole('button', { name: 'What changed' }).click();
    const past = page.getByRole('dialog', { name: 'What changed' });
    await past.getByRole('listitem').first().waitFor();
    await past.getByRole('button', { name: 'Undo' }).first().click();
    await page.waitForFunction((text) => ![...document.querySelectorAll('ol[aria-label="About me"] textarea')].some((t) => t.value === text), `Away on the 24th ${run}`);
    await shot('about-me-history');
    await page.keyboard.press('Escape');

    /* ---- decisions: one, then the one that replaces it */
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/decided?new=1`));
    await settle();
    const what = page.getByRole('textbox', { name: 'What was decided' });
    const why = page.getByRole('textbox', { name: 'Why' });
    assert.ok(await what.evaluate((el) => el === document.activeElement), 'New, Decision lands in the empty line');
    await page.keyboard.type(`Tickets cost four pounds ${run}`);
    await page.keyboard.press('Enter');
    await page.keyboard.type('It covers the hall');
    await page.keyboard.press('Enter');
    const rows = page.getByRole('list', { name: 'Decisions' }).getByRole('listitem');
    const old = rows.filter({ has: page.locator('.fact-text', { hasText: `Tickets cost four pounds ${run}` }) });
    await old.waitFor();
    await old.getByRole('button', { name: 'Change', exact: true }).click();
    await old.getByRole('textbox', { name: 'What was decided' }).fill(`Tickets are free ${run}`);
    await old.getByRole('textbox', { name: 'Why' }).fill('The hall waived its fee');
    await shot('decided-changing');
    await old.getByRole('button', { name: 'Save the change' }).click();
    await old.getByRole('link', { name: `Tickets are free ${run}` }).waitFor();
    assert.equal(await old.getAttribute('data-struck'), '');
    assert.deepEqual((await decided()).slice(0, 2).map((d) => d.stands), [true, false]);
    await shot('decided');
    // The AI starts from what stands, and is told what replaced the rest.
    const told = await app('brief', { project: 'LAU' });
    assert.ok(told.includes(`Tickets are free ${run}`) && told.includes(`${works}, always`), 'the brief carries both');
    assert.ok(!told.includes(`- Tickets cost four pounds ${run}`), 'a changed decision is not told as one that stands');

    /* ---- its own page, and back */
    await old.getByRole('link', { name: `Tickets are free ${run}` }).click();
    await settle();
    await page.getByRole('main').getByRole('button', { name: 'Decisions' }).click();
    await old.waitFor();
  } finally {
    await page.context().setOffline(false);
    for (const d of (await decided()).filter((d) => d.what.includes(run))) await rpc('mutation', 'decisions:remove', { id: d.id });
    for (const l of (await about()).lines.filter((l) => l.text.includes(run))) await change({ change: 'remove', line: l.id });
    await rpc('mutation', 'aboutMe:share', { workspaceId, shared: before.sharedWith.includes(workspaceId) });
    await rpc('mutation', 'aboutMe:setMode', { mode: before.mode });
  }
};

/** Holds what is sent to About me. `refuse` fails all of it as a lost connection does, until `pass`. */
async function holdWrites(page) {
  const held = [];
  let refused = false;
  const hold = async (route) => {
    if (!route.request().postData()?.includes('aboutMe:change')) return route.fallback();
    if (refused) return route.abort();
    held.push(route);
  };
  await page.route('**/api/rpc', hold);
  return {
    refuse: async () => {
      refused = true;
      for (const route of held) await route.abort();
    },
    pass: () => page.unroute('**/api/rpc', hold),
  };
}
