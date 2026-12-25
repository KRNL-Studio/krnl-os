// A person makes a theme of their own with the app as the preview, and gives it to someone else. With --phone, the easy view.
// Its words are measured on the page as it is drawn, over the print and over pictures that make it as hard as they can.
import assert from 'node:assert/strict';
import fs from 'node:fs';

const HARD = [
  // ground, paper, ink, action, spark
  { name: 'a middle grey', colours: ['#777777', '#808080', '#7a7a7a', '#ff0000', '#00ff00'] },
  { name: 'a bright ground', colours: ['#ffd400', '#ffffff', '#111111', '#ff00aa', '#00ffff'] },
  { name: 'a dark ground', colours: ['#101a2c', '#fffaf0', '#222222', '#ffffff', '#ffee00'] },
];

/** Someone's own CSS as it is on the page now. */
const ownCss = (page) => page.evaluate(() => document.getElementById('krnl-own-css')?.textContent ?? '');

export default async function themes({ page, url, state, settle, shot, rpc, person }) {
  const phone = page.viewportSize().width < 768;
  page.setDefaultTimeout(10_000);
  const today = url(`/w/${state.ids.workspaceId}/today`);
  const settings = url(`/w/${state.ids.workspaceId}/settings/appearance`);
  const button = (name, at = page) => at.getByRole('button', { name, exact: true });
  const group = (name, at = page) => at.getByRole('radiogroup', { name, exact: true });
  const pick = (name, choice, at = page) => group(name, at).getByRole('radio', { name: choice, exact: true }).click();
  const panel = page.getByRole('dialog', { name: /^Make/ });
  /** On a computer it is in the menu under the person's name. */
  const underName = async (at) => {
    await at.getByRole('button', { name: /: account and settings$/ }).click();
    await at.getByRole('menuitem', { name: 'Make it yours' }).click();
  };
  const open = async () => {
    if (!phone) return underName(page);
    await page.locator('.phone-bar').getByRole('button').click();
    await page.getByRole('option', { name: /^Make it yours/ }).click();
  };
  /** Changes a colour or a slider as a hand on it does. Answers with what the app looks like one frame later. */
  const set = (field, value) =>
    field.evaluate(async (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(requestAnimationFrame);
      const ground = getComputedStyle(document.querySelector('.living')).backgroundColor;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return ground;
    }, String(value));
  const colour = (label) => page.getByRole('group', { name: 'Colours' }).getByLabel(label, { exact: true });
  /** All that a theme sets on the page. */
  const look = (at = page) =>
    at.evaluate(() => {
      const root = document.documentElement;
      return [root.dataset.themeId, ...['krnl-theme', 'krnl-own', 'krnl-own-css'].map((id) => document.getElementById(id)?.textContent)].join('\n');
    });
  const library = () => rpc('query', 'appearance:library', {});

  await page.goto(today);
  await settle();

  await open();
  // ---- Every theme the app comes with can be read. ----
  for (const theme of await group('Theme').getByRole('radio').all()) {
    await theme.click();
    await readable(page, await theme.innerText());
  }
  await pick('Theme', 'Mixed');

  // ---- The app wears a change in the frame it is made, and a step back is one key. ----
  const chosen = await look();
  await button('Make a theme').click();
  await colour('Ground').waitFor();
  await pick('Movement', 'Still');
  await group('Movement').press('Tab');
  assert.equal(await set(colour('Ground'), '#1b4d3e'), 'rgb(27, 77, 62)', 'the ground changes in the same frame');
  const green = await look();
  await button('Undo').click();
  assert.notEqual(await look(), green);
  await button('Redo').click();
  assert.equal(await look(), green, 'redo brings the step back');
  if (!phone) {
    await colour('Ground').focus();
    await page.keyboard.press('ControlOrMeta+z');
    assert.notEqual(await look(), green, 'undo is one key');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    assert.equal(await look(), green);
  }
  await shot('themes-maker');
  if (phone) assert.equal(await group('What to change').count(), 0, 'a phone has the easy view only');

  // ---- Leaving without saving puts everything back. ----
  await button('Back').click();
  await page.waitForFunction(() => document.documentElement.dataset.themeId === 'mixed');
  assert.equal(await look(), chosen, 'nothing of it is left');
  await button('Carry on').click();
  await colour('Ground').waitFor();
  assert.equal(await colour('Ground').inputValue(), '#1b4d3e', 'what was not saved can be carried on with');

  // ---- Words can be read over the print, and over a picture. ----
  await pick('Movement', 'Still');
  const pictures = await hardPictures(page);
  for (const { name, colours } of HARD) {
    for (const [i, label] of ['Ground', 'Paper', 'Ink', 'Action', 'Spark'].entries()) await set(colour(label), colours[i]);
    await pick('Art', 'Full');
    await pick('Under the app', 'Mark');
    await readable(page, `the print on ${name}`);
    for (const [what, buffer] of Object.entries(pictures)) {
      await pick('Under the app', 'Picture');
      await page.locator('.make-drop input').last().setInputFiles({ name: `${what}.jpg`, mimeType: 'image/jpeg', buffer });
      await group('How it is printed').waitFor();
      await set(page.getByRole('slider', { name: 'Strength' }), 100);
      await page.locator('.living-picture[data-on]').waitFor();
      for (const way of ['In dots', 'As it is']) {
        await pick('How it is printed', way);
        await readable(page, `a picture of ${what}, ${way.toLowerCase()}, on ${name}`);
      }
    }
  }
  await shot('themes-picture');

  // ---- The app is the preview on every page, with the maker open beside it. ----
  const go = async (to) => {
    await page.evaluate((to) => (history.pushState(null, '', to), dispatchEvent(new PopStateEvent('popstate'))), to);
    await settle();
  };
  const worn = () => page.evaluate(() => document.documentElement.dataset.themeId);
  const making = await worn();
  await onEveryPage(async (what, to) => {
    await go(to);
    assert.ok(await panel.isVisible(), `the maker stays open on ${what}`);
    assert.equal(await worn(), making, `${what} wears it`);
    await readable(page, `a picture on ${what}`);
  }, { state, rpc });
  await go(new URL(today).pathname);

  if (!phone) {
    // ---- CSS that hides the panel, or the way back to it, is not worn. ----
    await pick('What to change', 'CSS');
    const css = page.getByRole('textbox', { name: 'Your CSS' });
    for (const bad of ['.side-panel { display: none }', '* { visibility: hidden !important }', 'body { opacity: 0 }', '#root > * { transform: translateX(200vw) }', '.side-panel::after { content: ""; position: absolute; inset: 0; z-index: 99; background: red }', '.side-panel { animation: go .3s .5s forwards } @keyframes go { to { opacity: 0 } }', '.rail { display: none }', '.rail a { pointer-events: none }', 'a[href$="/settings"] { opacity: 0 }']) {
      await css.fill(bad);
      await panel.getByRole('alert').filter({ hasText: 'Your CSS hides this panel' }).waitFor().catch(() => assert.fail(`${bad} is still worn`));
      assert.equal(await ownCss(page), '', `${bad} is off`);
      assert.ok(await button('Save').isDisabled());
    }
    await css.fill('h1 { letter-spacing: 0px; position: relative }\n.oops { colr: red }');
    await panel.getByRole('alert').filter({ hasText: 'Your CSS hides this panel' }).waitFor({ state: 'detached' });
    await panel.getByText(/colr/).first().waitFor();
    await shot('themes-css');
    await css.fill('* { outline: 3px solid red !important; pointer-events: auto }\nh1 { letter-spacing: 1px }');
    await pick('What to change', 'The look');
  }

  // ---- Saved, it is there on the next visit. The person's own CSS is off where KRNL OS asks something that matters. ----
  const label = `Fern ${Date.now().toString(36)}`;
  await page.getByLabel('Name', { exact: true }).fill(label);
  await button('Save').click();
  await button(`Change ${label}`).waitFor();
  const saved = (await library()).find((t) => t.name === label);
  assert.ok(saved?.own.picture.file.match(/^(?!0+$)[0-9a-z]{32}$/), 'its picture is with the workspace files');
  await page.reload();
  await page.locator('.living-picture[data-on]').waitFor({ state: 'attached' });
  await settle();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.themeId), saved.id);
  if (!phone) {
    const outline = () => page.locator('main').first().evaluate((el) => getComputedStyle(el).outlineStyle);
    assert.equal(await outline(), 'solid', 'their CSS is on');
    await page.goto(settings);
    await settle();
    assert.notEqual(await outline(), 'solid', 'their CSS is off in Settings');
    await page.goto(today);
    await settle();
  }
  if (phone) return;

  // ---- It goes to someone else as a file. It is on show before it is theirs, and none of the maker's own CSS is in it. ----
  await open();
  await button(`More for ${label}`).click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: 'Save as a file' }).click()]);
  const text = fs.readFileSync(await download.path(), 'utf8');
  assert.ok(!text.includes('solid red') && !text.includes('"css"'), 'free CSS does not travel');
  assert.match(text, /letter-spacing/);

  const { workspaceId } = state.ids;
  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
  const bea = await person('bea');
  await bea.rpc('mutation', 'rooms:enter', { code: display });
  await bea.page.goto(today);
  await underName(bea.page);
  await pick('Theme', 'Light', bea.page);
  const hers = await look(bea.page);
  const field = bea.page.getByLabel('Theme file');
  const asked = [];
  bea.page.on('request', (r) => !r.url().startsWith(url('/')) && !/^(?:blob|data):/.test(r.url()) && asked.push(r.url()));
  for (const [what, change] of [
    ['a rule that loads something', (t) => (t.theme.own.rules = [{ on: 'h1', set: { background: 'url(https://example.com/x)' } }])],
    ['free CSS', (t) => (t.theme.own.css = 'h1 { background: url(https://example.com/x) }')],
    ['a rule that covers the page', (t) => (t.theme.own.rules = [{ on: 'h1', set: { position: 'fixed' } }])],
  ]) {
    const bad = JSON.parse(text);
    change(bad);
    await field.setInputFiles({ name: 'theme.krnl.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bad)) });
    await bea.page.getByRole('alert').filter({ hasText: 'does not take from a file' }).waitFor();
    assert.equal(await look(bea.page), hers, `${what} is refused`);
    await field.setInputFiles({ name: 'theme.krnl.json', mimeType: 'application/json', buffer: Buffer.from(text) });
    await bea.page.getByRole('status').filter({ hasText: `${label} is on show` }).waitFor();
    assert.notEqual(await look(bea.page), hers);
    await button('No thanks', bea.page).click();
    await bea.page.waitForFunction(() => document.documentElement.dataset.themeId === 'light');
    assert.equal(await look(bea.page), hers, 'she had only looked at it');
  }
  await field.setInputFiles({ name: 'theme.krnl.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await button('Keep it', bea.page).click();
  await button(`Change ${label}`, bea.page).waitFor();
  assert.equal((await bea.rpc('query', 'appearance:library', {})).find((t) => t.name === label).own.css, undefined);

  // ---- Or it is offered to everyone in the workspace, until it is not. ----
  await button(`More for ${label}`).click();
  await page.getByRole('menuitem', { name: 'Offer it to the workspace' }).click();
  await group(/^From /, bea.page).or(bea.page.getByRole('radiogroup', { name: /^From / })).getByRole('radio', { name: label }).click();
  await bea.page.waitForFunction((id) => document.documentElement.dataset.themeId === id, saved.id);
  await bea.page.locator('.living-picture[data-on]').waitFor({ state: 'attached' });
  await bea.shot('themes-offered');
  assert.equal(await ownCss(bea.page), '');
  await button(`More for ${label}`).click();
  await page.getByRole('menuitem', { name: 'Stop offering it' }).click();
  await bea.page.getByRole('radiogroup', { name: /^From / }).waitFor({ state: 'detached' });
  assert.deepEqual(asked, [], 'nothing was asked for from outside');

  // ---- Deleted, it is gone from the account, and the app is as it was. ----
  await button(`More for ${label}`).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
  await page.waitForFunction((id) => document.documentElement.dataset.themeId !== id, saved.id);
  assert.equal((await library()).some((t) => t.name === label), false);
}

/** The pages that are mostly words, each with something on it, and as they were afterwards. */
async function onEveryPage(look, { state, rpc }) {
  const { workspaceId, projectId } = state.ids;
  const { line } = await rpc('mutation', 'aboutMe:change', { change: 'add', text: 'Reads over a picture' });
  const id = await rpc('mutation', 'decisions:create', { workspaceId, projectId, what: 'Words stay readable', why: 'Whatever lies under them' });
  try {
    const { knowledge, doc, chat } = state.routes;
    const w = `/w/${workspaceId}`;
    for (const [what, to] of [['Docs', knowledge], ['a page', doc], ['Chat', chat], ['About me', `${w}/about`], ['Decisions', `${w}/p/${projectId}/decided`]]) await look(what, to);
  } finally {
    await rpc('mutation', 'aboutMe:change', { change: 'remove', line });
    await rpc('mutation', 'decisions:remove', { id: typeof id === 'string' ? id : id.id });
  }
}

/** Two pictures no word would choose to lie on: small blocks of black and white, and bands of the brightest colours. */
async function hardPictures(page) {
  const made = await page.evaluate(() => {
    const draw = (paint) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 1600, height: 1000 });
      paint(canvas.getContext('2d'));
      return canvas.toDataURL('image/jpeg', 0.9).split(',')[1];
    };
    return {
      noise: draw((g) => {
        for (let i = 0; i < 1600; i += 20) for (let j = 0; j < 1000; j += 20) ((g.fillStyle = (i * 7 + j * 13) % 3 ? '#000' : '#fff'), g.fillRect(i, j, 20, 20));
      }),
      bands: draw((g) => ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff', '#ffffff', '#000000'].forEach((c, i) => ((g.fillStyle = c), g.fillRect(i * 200, 0, 200, 1000)))),
    };
  });
  return Object.fromEntries(Object.entries(made).map(([name, data]) => [name, Buffer.from(data, 'base64')]));
}

/** The page once nothing on it moves any more. */
async function steady(page) {
  let last = await page.screenshot();
  for (let i = 0; i < 60; i++) {
    const next = await page.screenshot();
    if (next.equals(last)) return next;
    last = next;
  }
  throw new Error('the page does not come to rest');
}

/** Every word that shows on the page, its colour and where it is. */
async function wordsOn(page) {
  // A button's words take a moment to turn to a new theme's colour. In between they are neither the old one nor the new. And a
  // project's letter only stands in for its print until that is drawn, unless the theme has no art.
  await page.waitForFunction(
    () =>
      !document.getAnimations().some((a) => a instanceof CSSTransition) &&
      (document.documentElement.dataset.art === 'off' || !document.querySelector('span.project-print')),
  );
  return page.evaluate(() => {
    const found = [];
    // What lies under the panel is not on show.
    const panel = document.querySelector('.side-panel');
    const over = panel?.getBoundingClientRect();
    const [right, foot] = !over ? [innerWidth, innerHeight] : over.width > innerWidth * 0.9 ? [innerWidth, over.top] : [over.left, innerHeight];
    const tree = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = tree.nextNode(); node; node = tree.nextNode()) {
      const el = node.parentElement;
      if (!/[\p{L}\p{N}]/u.test(node.data) || !el || el.closest('[disabled],[aria-disabled="true"],[data-disabled],option,script,style')) continue;
      const style = getComputedStyle(el);
      let solid = 1;
      for (let at = el; at; at = at.parentElement) solid *= Number(getComputedStyle(at).opacity);
      // Some buttons show when the pointer is on their row.
      if (style.visibility !== 'visible' || solid < 0.05) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const inside = panel?.contains(el);
      // The part of it that shows: a long line is cut off by the box it is in, and a label for a screen reader has no room at all.
      let [left, top, end, base] = [0, 0, inside ? innerWidth : right, inside ? innerHeight : foot];
      for (let at = el; at; at = at.parentElement) {
        const { overflowX, overflowY, display } = getComputedStyle(at);
        const box = at.getBoundingClientRect();
        if (display === 'inline' || display === 'contents') continue;
        if (overflowX !== 'visible') [left, end] = [Math.max(left, box.left), Math.min(end, box.right)];
        if (overflowY !== 'visible') [top, base] = [Math.max(top, box.top), Math.min(base, box.bottom)];
      }
      for (const box of range.getClientRects()) {
        const [x0, y0] = [Math.max(left, box.left), Math.max(top, box.top)];
        const [x1, y1] = [Math.min(end, box.right), Math.min(base, box.bottom)];
        if (x1 - x0 < 2 || y1 - y0 < 4) continue;
        const on = document.elementFromPoint((x0 + x1) / 2, (y0 + y1) / 2);
        if (!on || !(on.contains(el) || el.contains(on))) continue;
        found.push({ text: node.data.trim().slice(0, 40), colour: style.color, solid, box: [x0, y0, x1, y1].map(Math.round) });
      }
    }
    return found;
  });
}

/** Every word on the page has 4.5:1 against what is drawn behind it. */
export async function readable(page, what) {
  // A theme may go on between the reading of the words and the picture of what is behind them. Then both are of another page.
  let words = await wordsOn(page);
  let picture;
  for (let last; JSON.stringify(words) !== last; words = await wordsOn(page)) {
    last = JSON.stringify(words);
    const hide = await page.addStyleTag({ content: '*,*::before,*::after{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;transition:none!important} svg{visibility:hidden!important}' });
    picture = (await steady(page)).toString('base64');
    await hide.evaluate((el) => el.remove());
  }
  const bad = await page.evaluate(
    async ([picture, words]) => {
      const image = await createImageBitmap(new Blob([Uint8Array.from(atob(picture), (c) => c.charCodeAt(0))]));
      const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
      const g = canvas.getContext('2d', { willReadFrequently: true });
      g.drawImage(image, 0, 0);
      const k = image.width / innerWidth;
      const one = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
      const light = ([r, gr, b]) => [r, gr, b].map((n) => ((n /= 255) <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4)).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
      const against = (ink, ground) => {
        const [a, b] = [light(ink), light(ground)].sort((a, b) => b - a);
        return (a + 0.05) / (b + 0.05);
      };
      return words.flatMap(({ text, colour, solid, box }) => {
        const [x0, y0, x1, y1] = box.map((n) => Math.round(n * k));
        const { data } = g.getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
        const seen = new Map();
        for (let i = 0; i < data.length; i += 4) {
          const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
          seen.set(key, (seen.get(key) ?? 0) + 1);
        }
        let [worst, short] = [21, 0];
        for (const [key, n] of seen) {
          const ground = [key >> 16, (key >> 8) & 255, key & 255];
          one.fillStyle = `rgb(${ground})`;
          one.fillRect(0, 0, 1, 1);
          one.globalAlpha = solid;
          one.fillStyle = colour;
          one.fillRect(0, 0, 1, 1);
          one.globalAlpha = 1;
          const ratio = against(one.getImageData(0, 0, 1, 1).data, ground);
          worst = Math.min(worst, ratio);
          if (ratio < 4.45) short += n;
        }
        // A hairline under the words or the corner of a button may be in the box.
        const part = short / (data.length / 4);
        return part > 0.01 ? [`${text}: ${worst.toFixed(2)} on ${Math.round(part * 100)}% of it`] : [];
      });
    },
    [picture, words],
  );
  assert.ok(words.length > 5, 'there are words to look at');
  assert.deepEqual(bad, [], `words that cannot be read over ${what}`);
}
