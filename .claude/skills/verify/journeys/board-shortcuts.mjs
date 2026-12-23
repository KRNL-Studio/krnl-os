/* Every key the board advertises does what it says (KOB-85), and none of them fires while
   text is being written. Labels follow the computer: Ctrl and Shift here on Linux.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-shortcuts.mjs */

const card = (id, x, y, text) => ({
  id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k' + id, kind: 'text', text }], children: [],
});

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const board = {
    id: 'sk1', name: 'Shortcuts', theme: 'brutalist', flow: false, links: [],
    arrows: [{ id: 'a1', from: { cardId: 'A' }, to: { cardId: 'B' } }],
    cards: [card('A', 0, 0, 'Alpha'), card('B', 900, 600, 'Beta')],
  };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: board.name, board: JSON.stringify(board) });
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
  let f;
  for (let i = 0; i < 200; i++) {
    f = page.frames().find((x) => x.url().includes('/canvas/'));
    if (f && (await f.evaluate(() => !!document.querySelector('#viewport [data-c]')).catch(() => false))) break;
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(400);
  const meta = process.platform === 'darwin' ? 'Meta' : 'Control';
  const s = () => f.evaluate(() => ({
    cards: Atlas.board.cards.length, kinds: Atlas.board.cards.map((c) => c.components[0]?.kind),
    z: Math.round(camera.z * 1000) / 1000, cam: [Math.round(camera.x), Math.round(camera.y)],
    picked: Atlas.picked.size, sel: Atlas.sel.cardId, flow: Atlas.board.flow !== false,
    present: Present.on, side: sidebarHidden(), typing: !!document.activeElement?.isContentEditable,
    xy: Atlas.board.cards.map((c) => [c.x, c.y]),
  }));
  // Put the keyboard on the canvas, with nothing selected and nothing being written.
  const settle = async () => {
    for (let i = 0; i < 3 && (await s()).typing; i++) await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
  };
  await page.locator('iframe[src^="/canvas/"]').focus();
  await f.evaluate(() => document.body.focus());

  // The tools: N, H, L, K add that kind of card, with the caret in it.
  for (const [key, kind] of [['n', 'text'], ['h', 'title'], ['l', 'bullets'], ['k', 'checklist']]) {
    await settle();
    const before = await s();
    await page.keyboard.press(key);
    await page.waitForTimeout(200);
    const after = await s();
    expect(after.cards === before.cards + 1 && after.kinds.at(-1) === kind && after.typing, `${key.toUpperCase()} adds a ${kind} card, ready to type`, after);
  }
  // Typing a letter into that card is writing, not a shortcut.
  const writing = await s();
  await page.keyboard.type('nhlk');
  await page.waitForTimeout(150);
  expect((await s()).cards === writing.cards, 'letters typed into a card do not add cards');

  // I opens the image picker. Headless Chromium now and then drops a file chooser that the page
  // asked for properly (it did so on the code before KOB-112 too), so the request counts as well:
  // a click on a file input while the key press still gives the page user activation.
  await settle();
  await f.evaluate(() => {
    window.__picker = false;
    const click = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type === 'file' && navigator.userActivation?.isActive) window.__picker = true;
      return click.call(this);
    };
  });
  const chooser = page.waitForEvent('filechooser', { timeout: 3000 }).then(() => true, () => false);
  await page.keyboard.press('i');
  expect((await chooser) || (await f.evaluate(() => window.__picker)), 'I opens the image picker');
  await page.waitForTimeout(300);

  await settle();
  let before = await s();
  await page.keyboard.press(`${meta}+Enter`);
  await page.waitForTimeout(200);
  expect((await s()).cards === before.cards + 1, `${meta}+Enter makes a new card`);

  await settle();
  await f.evaluate(() => Atlas.select('A', null));
  before = await s();
  await page.keyboard.press(`${meta}+d`);
  await page.waitForTimeout(200);
  expect((await s()).cards === before.cards + 1, `${meta}+D duplicates the selected card`);

  await settle();
  await page.keyboard.press(`${meta}+a`);
  await page.waitForTimeout(100);
  expect((await s()).picked === (await s()).cards, `${meta}+A selects every card`);
  await settle();

  await f.evaluate(() => { camera.z = 1; camera.apply(); });
  await page.keyboard.press(`${meta}+Equal`);
  await page.waitForTimeout(100);
  const zin = (await s()).z;
  await page.keyboard.press(`${meta}+Minus`);
  await page.waitForTimeout(100);
  const zout = (await s()).z;
  expect(zin > 1 && zout < zin, `${meta}+= zooms in and ${meta}+- zooms out`, { zin, zout });
  expect(await page.evaluate(() => Math.round(devicePixelRatio * 100) / 100) === 1, 'the browser itself did not zoom');

  await page.keyboard.press('Shift+Digit0');
  await page.waitForTimeout(100);
  expect((await s()).z === 1, 'Shift+0 goes to actual size', await s());
  await page.keyboard.press('Shift+Digit1');
  await page.waitForTimeout(600);
  const fitted = await s();
  expect(fitted.z !== 1, 'Shift+1 fits the board', fitted);

  before = await s();
  await page.keyboard.press('Shift+l');
  await page.waitForTimeout(200);
  expect((await s()).flow !== before.flow, 'Shift+L turns the layout on or off');
  await page.keyboard.press('Shift+l');
  await page.waitForTimeout(200);

  before = await s();
  await page.keyboard.press('Shift+t');
  await page.waitForTimeout(400);
  const hint = await f.evaluate(() => document.getElementById('hint')?.textContent || '');
  const tidied = JSON.stringify((await s()).xy) !== JSON.stringify(before.xy);
  expect(tidied || /tid(y|ied)/i.test(hint), 'Shift+T tidies the board, or says why it cannot', { hint });

  await page.keyboard.press(`${meta}+Backslash`);
  await page.waitForTimeout(200);
  expect((await s()).side !== before.side, `${meta}+\\ opens or closes the sidebar`);

  await page.keyboard.press(`${meta}+Shift+p`);
  await page.waitForTimeout(400);
  expect((await s()).present, `${meta}+Shift+P presents`);
  await shot('shortcuts-presenting');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  expect(!(await s()).present, 'Escape stops presenting');

  // Labels follow the computer, in the list and in the tooltips.
  await page.keyboard.press('?');
  await page.waitForTimeout(200);
  const list = await f.evaluate(() => document.getElementById('keysBody').innerText);
  const tips = await f.evaluate(() => [...document.querySelectorAll('#status [data-act], #tools [data-tool], #toggleSide')].map((b) => b.dataset.tip || ""));
  const mod = process.platform === 'darwin' ? '⌘' : 'Ctrl+';
  expect(list.includes(`${mod}${process.platform === 'darwin' ? ' ' : ''}D`) && tips.some((t) => t.includes('(Shift+1)') || t.includes('(⇧ 1)')),
    'the list and tooltips name keys the way this computer writes them', { tips });
  expect(!/⌥ ?⌘ ?L|⇧ ?⌘ ?T|⌘ ?0\b/.test(list + tips.join()), 'no old key that does nothing is still advertised');
  await shot('shortcuts-list');
};
