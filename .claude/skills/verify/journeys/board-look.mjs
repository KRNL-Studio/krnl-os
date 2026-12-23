/* The board's look (KOB-112): one look, the app's, with three choices left. Each choice
   works and undoes; a board saved with a theme and typography of its own opens in the
   app's look and keeps those fields untouched; the board follows the app into dark mode
   while it is open.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-look.mjs */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

// What older boards carry: a theme, board typography, a card's own font, size, weight,
// tone and alignment, a dark "ink" card, and arrow settings.
const legacy = {
  id: 'lk1', name: 'Old look', theme: 'marker', flow: false, links: [],
  type: { text: { family: 'hand', size: 30, weight: 750, tone: 'accent' } },
  arrowWidth: 6, arrowOpacity: 0.1,
  arrows: [{ id: 'a1', from: { cardId: 'A' }, to: { cardId: 'B' } }],
  cards: [
    {
      id: 'A', x: 0, y: 0, width: { mode: 'fixed', value: 320 }, height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: 'white' }, children: [],
      components: [
        { id: 'kA1', kind: 'headline', text: 'Plan' },
        { id: 'kA2', kind: 'text', text: 'Old words', family: 'serif', size: 40, weight: 750, tone: 'accent', align: 'right' },
      ],
    },
    {
      id: 'B', x: 420, y: 0, width: { mode: 'fixed', value: 320 }, height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: 'ink' }, children: [],
      components: [{ id: 'kB1', kind: 'text', text: 'Was a dark card' }],
    },
  ],
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: legacy.name, board: JSON.stringify(legacy) });
  const open = async () => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    for (let i = 0; i < 200; i++) {
      const f = page.frames().find((x) => x.url().includes('/canvas/'));
      if (f && (await f.evaluate(() => !!document.querySelector('#viewport [data-c]')).catch(() => false))) return f;
      await page.waitForTimeout(50);
    }
    throw new Error('the board did not open');
  };
  let f = await open();
  await page.waitForTimeout(400);
  const meta = process.platform === 'darwin' ? 'Meta' : 'Control';
  const look = (sel) => f.evaluate((s) => {
    const el = document.querySelector(s);
    const cs = getComputedStyle(el);
    return { font: cs.fontFamily, size: cs.fontSize, weight: cs.fontWeight, align: cs.textAlign, colour: cs.color,
             bg: cs.backgroundColor, border: cs.borderTopWidth, transform: cs.transform };
  }, sel);
  const vars = () => f.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue(n).trim();
    return { fg: v('--foreground'), bg: v('--background'), yellow: v('--warning-bg'), grey: v('--ink-100'), dark: document.documentElement.classList.contains('dark') };
  });
  const model = () => f.evaluate(() => JSON.parse(JSON.stringify(Atlas.board)));

  // 1. One look: the app's typeface and ink, whatever the board asked for.
  const text = await look('[data-k="kA2"]');
  const v = await vars();
  expect(/Geist/.test(text.font), 'text is set in the app typeface', text.font);
  expect(text.size === '15px' && text.weight === '400' && (text.align === 'left' || text.align === 'start'), 'old size, weight and alignment have no effect', text);
  expect(await f.evaluate(() => document.fonts.check('15px "Geist Variable"')), 'the app typeface has loaded in the canvas');
  expect(await f.evaluate(() => typeof window.Themes === 'undefined' && !document.getElementById('grain')), 'no theme machinery is left');
  expect((await look('[data-c="A"]')).transform === 'none', 'cards sit square');
  const ink = await look('[data-c="B"]');
  expect(ink.colour === (await look('[data-c="A"]')).colour, 'an old dark card has ordinary text');
  expect((await f.evaluate(() => document.querySelector('[data-c="B"]').style.getPropertyValue('--fill').trim())) === 'var(--note-grey)', 'an old dark card shows grey');
  expect((await f.evaluate(() => getComputedStyle(document.querySelector('.wire')).strokeWidth)) === '1.5px', 'arrows draw at the one weight');
  const kept = await model();
  expect(kept.theme === 'marker' && kept.type?.text?.family === 'hand' && kept.arrowWidth === 6
      && kept.cards[0].components[1].family === 'serif' && kept.cards[0].components[1].size === 40 && kept.cards[0].components[1].align === 'right',
    'the old fields are still on the board, untouched', { theme: kept.theme, type: kept.type, k: kept.cards[0].components[1] });
  await shot('look-legacy');

  // 2. Card colour: six swatches, and one click recolours.
  await f.evaluate(() => { if (sidebarHidden()) document.getElementById('toggleSide').click(); Atlas.select('A'); });
  await page.waitForTimeout(250);
  const side = f.locator('#body');
  const names = await side.locator('.sw').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(names.join() === 'White,Yellow,Green,Blue,Pink,Grey', 'six note colours, named', names);
  await side.getByRole('button', { name: 'Yellow' }).click();
  await page.waitForTimeout(150);
  let m = await model();
  expect(m.cards[0].chrome.fill === 'butter' && m.cards[0].chrome.background === true, 'Yellow colours the card', m.cards[0].chrome);
  const yellowBg = (await look('[data-c="A"]')).bg;
  expect(yellowBg !== 'rgba(0, 0, 0, 0)' && yellowBg !== (await look('[data-c="B"]')).bg, 'the card shows the colour', yellowBg);
  expect(await side.getByRole('button', { name: 'Yellow' }).getAttribute('aria-pressed') === 'true', 'the swatch shows as chosen');

  // 3. Border: one switch.
  const borderSwitch = side.getByRole('switch', { name: 'Border' });
  expect(await borderSwitch.getAttribute('aria-checked') === 'true', 'the border switch starts on');
  await borderSwitch.click();
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards[0].chrome.border === false && (await look('[data-c="A"]')).border === '0px', 'the switch takes the border off', m.cards[0].chrome);
  await page.keyboard.press(`${meta}+z`);
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards[0].chrome.border === true && (await look('[data-c="A"]')).border === '1px', 'undo puts the border back');

  // 4. Text size: one part, then the whole card.
  await f.evaluate(() => Atlas.select('A', 'kA2'));
  await page.waitForTimeout(150);
  await side.getByRole('button', { name: 'Large' }).click();
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards[0].components[1].textSize === 'l' && (await look('[data-k="kA2"]')).size === '18px', 'Large makes this part larger');
  expect(!m.cards[0].components[0].textSize, 'the other part is left alone');
  await f.evaluate(() => Atlas.select('A'));
  await page.waitForTimeout(150);
  await side.getByRole('button', { name: 'Small' }).click();
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards[0].components.every((k) => k.textSize === 's'), 'Small with the card selected sizes every part', m.cards[0].components);
  expect((await look('[data-k="kA1"]')).size === '17px' && (await look('[data-k="kA2"]')).size === '13px', 'a small heading stays larger than small text');
  await page.keyboard.press(`${meta}+z`);
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards[0].components[1].textSize === 'l' && !m.cards[0].components[0].textSize, 'one undo takes back the whole card');
  await shot('look-choices');

  // 5. An old theme change still replays and changes nothing you can see.
  const before = await look('[data-c="A"]');
  await f.evaluate(() => Atlas.apply({ type: 'setTheme', theme: 'paper' }));
  await page.waitForTimeout(150);
  expect(JSON.stringify(await look('[data-c="A"]')) === JSON.stringify(before), 'setTheme changes nothing on screen');

  // 6. The board follows the app into dark mode while it is open.
  expect(!v.dark, 'the board starts light, as the app does');
  await f.evaluate(() => { Atlas.select(null); document.body.focus(); });
  await page.keyboard.press(`${meta}+k`);
  await page.getByRole('dialog', { name: 'Find or do anything' }).getByRole('combobox').fill('Dark');
  await page.getByRole('option', { name: /Use the Dark theme/ }).click();
  await f.locator('html.dark').waitFor();
  const d = await vars();
  expect(d.dark && d.bg !== v.bg && d.fg !== v.fg, 'switching the app to dark switches the board', d);
  expect((await look('[data-k="kB1"]')).colour !== text.colour, 'text turns light');
  await shot('look-dark');

  // 7. What was saved: the new choices, and the old fields as they were.
  await page.waitForTimeout(3000);
  f = await open();
  await page.waitForTimeout(300);
  expect((await vars()).dark, 'a board opened in dark mode is dark from the start');
  // The board draws its snapshot first. Changes made since the last snapshot follow a moment later, once
  // the page has read them, so wait for them rather than read the board as it first appears.
  let saved = await model();
  for (let t = Date.now(); Date.now() - t < 5000 && saved.cards[0].chrome.fill !== 'butter'; saved = await model()) await page.waitForTimeout(100);
  expect(saved.cards[0].chrome.fill === 'butter' && saved.cards[0].components[1].textSize === 'l', 'the choices survive a reload', saved.cards[0]);
  expect(saved.theme === 'paper' && saved.cards[0].components[1].family === 'serif' && saved.cards[1].chrome.fill === 'ink',
    'the old fields survive a reload, as they were written');
  const ops = await rpc('query', 'boards:ops', { boardId, after: 0 });
  expect(ops.some((o) => JSON.parse(o.op).type === 'setTheme'), 'the server took the setTheme op');
};
