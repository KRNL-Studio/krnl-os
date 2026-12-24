/* How long a theme takes to go on, and whether a slider in the maker keeps up with the hand, with the processor slowed four times. The
   last themes hold as much as a theme may: the longest drawing, the largest picture and the most CSS.

     node .claude/skills/verify/atlas-verify.mjs up --built
     node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/theme-speed.mjs --gpu

   It fails when one of those takes longer than the slowest theme we ship. SPEED_SLOW is how many times the processor is slowed.
   SPEED_LIMIT is how long any theme may take in ms, for a machine you know. */
import assert from 'node:assert/strict';

const slow = Number(process.env.SPEED_SLOW ?? 4);
const limit = Number(process.env.SPEED_LIMIT ?? 0);

export default async function themeSpeed({ page, url, state, settle, shot, rpc }) {
  const { workspaceId } = state.ids;
  const button = (name) => page.getByRole('button', { name, exact: true });
  const group = (name) => page.getByRole('radiogroup', { name, exact: true });
  const pick = (name, choice) => group(name).getByRole('radio', { name: choice, exact: true }).click();
  await page.goto(url(`/w/${workspaceId}/today`));
  await settle();
  await page.getByRole('button', { name: /: account and settings$/ }).click();
  await page.getByRole('menuitem', { name: 'Make it yours' }).click();

  // ---- Themes with as much in them as there may be. ----
  await pick('Theme', 'Mixed');
  await button('Make a theme').click();
  await page.getByLabel('Name', { exact: true }).fill('Plain one');
  await button('Save').click();
  await button('Change Plain one').waitFor();
  const plain = (await rpc('query', 'appearance:library', {})).find((t) => t.name === 'Plain one');
  const { file, hash } = await rpc('mutation', 'appearance:addPicture', { workspaceId, data: await largest(page) });
  // 60 outlines of 25 points: 1,500 points, and as long as they may be together.
  const lines = Array.from({ length: 60 }, (_, i) => {
    const [x, y] = [-198 + (i % 10) * 44, -165 + Math.floor(i / 10) * 66];
    return Array.from({ length: 25 }, (_, k) => [Math.round(x + (k % 2 ? 19 : 22) * Math.cos((k / 25) * 2 * Math.PI)) + 0, Math.round(y + (k % 2 ? 17 : 20) * Math.sin((k / 25) * 2 * Math.PI)) + 0]).flat();
  });
  const one = (i) => `.a${i} .b${i} > p:hover, [data-slot="button"].c${i} { padding: 1px 2px 3px 4px; border-radius: ${i % 9}px; letter-spacing: 0.0${i % 9}em }\n`;
  let css = '';
  for (let i = 0; css.length + one(i).length < 20_000; i++) css += one(i);
  const make = (id, name, own) => ({ ...plain, id: `made-${id.repeat(16)}`, name, own: { ...plain.own, ...own } });
  const themes = [
    make('a', 'Longest drawing', { drawing: { lines, solid: true } }),
    make('b', 'Largest picture in dots', { picture: { file, hash, way: 'dots', strength: 100, blur: 0 } }),
    make('c', 'Largest picture as it is', { picture: { file, hash, way: 'plain', strength: 100, blur: 60 } }),
    make('d', 'Most CSS', { css }),
    make('e', 'All of it', { css, drawing: { lines, solid: true }, letters: { words: 'serif', titles: 'mono' } }),
  ];
  for (const value of themes) await rpc('mutation', 'appearance:save', { value });
  const yours = group('Yours');
  await yours.getByRole('radio', { name: 'All of it' }).waitFor();
  await settle();

  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
  /** Does `act` in the page. Answers with how long the app was busy until it was laid out, until it was drawn, and what came after. */
  const timed = (locator, value) =>
    locator.evaluate(async (el, value) => {
      const long = [];
      const watcher = new PerformanceObserver((list) => long.push(...list.getEntries().map((e) => e.duration)));
      const worn = () => document.documentElement.dataset.themeId;
      const [start, before] = [performance.now(), worn()];
      if (value === undefined) {
        const on = el.getAttribute('aria-checked') === 'true';
        el.click();
        // The press shows first, and a theme that was not on goes on after that.
        while (!on && worn() === before) await new Promise((next) => requestAnimationFrame(() => setTimeout(next)));
      }
      else {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // React puts a click's changes on the page once the click is over.
      await null;
      document.body.getBoundingClientRect();
      const laid = performance.now() - start;
      watcher.observe({ type: 'longtask' });
      await new Promise((next) => requestAnimationFrame(() => setTimeout(next)));
      const drawn = performance.now() - start;
      const ground = getComputedStyle(document.querySelector('.living')).backgroundColor;
      await new Promise((next) => setTimeout(next, 200));
      watcher.disconnect();
      return { laid: Math.round(laid), drawn: Math.round(drawn), longest: Math.round(Math.max(0, ...long)), ground };
    }, value);

  // ---- Choosing a theme, each from the same other one, so all of its colours change. ----
  const other = (name) => group('Theme').getByRole('radio', { name: name === 'Cobalt' ? 'Rose' : 'Cobalt', exact: true });
  const time = async (at) => {
    const rows = {};
    for (const radio of await at.getByRole('radio').all()) {
      const name = (await radio.innerText()).trim();
      const seen = [];
      for (let i = 0; i < 4; i++) {
        await timed(other(name));
        seen.push(await timed(radio));
      }
      // The first time its code and its files come too.
      rows[name] = middle(seen.slice(1));
    }
    return rows;
  };
  const ours = await time(group('Theme'));
  const full = await time(yours);
  console.log(`APPLY, ${slow} times slower, ms`);
  console.table({ ...ours, ...full });

  // ---- A hand on a slider in the maker, over the longest drawing and the largest picture. ----
  const drags = {};
  for (const [name, fields] of [
    ['Longest drawing', { Corners: [2, 5, 9, 14, 20], 'Text size': [13, 14, 15, 16, 14] }],
    ['Largest picture in dots', { Strength: [20, 40, 60, 80, 100], Blur: [10, 30, 50, 70, 90] }],
    ['Largest picture as it is', { Strength: [20, 40, 60, 80, 100], Blur: [10, 30, 50, 70, 90] }],
  ]) {
    await yours.getByRole('radio', { name }).click();
    await button(`Change ${name}`).click();
    await page.getByRole('group', { name: 'Colours' }).waitFor();
    await settle();
    const ground = page.getByRole('group', { name: 'Colours' }).getByLabel('Ground', { exact: true });
    const steps = ['#203040', '#214050', '#225060', '#236070', '#247080'];
    const seen = [];
    for (const step of steps) seen.push({ ...(await timed(ground, step)), step });
    for (const { ground, step } of seen) assert.equal(ground, `rgb(${[1, 3, 5].map((i) => parseInt(step.slice(i, i + 2), 16)).join(', ')})`, 'the ground is there in the same frame');
    drags[`${name}: Ground`] = middle(seen);
    for (const [field, values] of Object.entries(fields)) {
      const slider = page.getByRole('slider', { name: field });
      const all = [];
      for (const value of values) all.push(await timed(slider, String(value)));
      drags[`${name}: ${field}`] = middle(all);
    }
    await shot(`theme-speed-${name.split(' ').at(-1)}`);
    await button('Back').click();
    await yours.waitFor();
  }
  console.log(`A STEP OF A DRAG, ${slow} times slower, ms`);
  console.table(drags);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

  // No theme someone makes may be slower to put on than the slowest we ship.
  const most = Math.max(...Object.values(ours).map((row) => row.laid));
  for (const [name, { laid }] of Object.entries(full)) assert.ok(laid <= most * 1.2, `${name} takes ${laid} ms to go on, and ours take ${most} at the most`);
  if (limit) for (const [name, { laid }] of Object.entries({ ...ours, ...full })) assert.ok(laid <= limit, `${name} takes ${laid} ms to go on`);
}

const middle = (all) => Object.fromEntries(['laid', 'drawn', 'longest'].map((key) => [key, all.map((one) => one[key]).sort((a, b) => a - b)[Math.floor(all.length / 2)]]));

/** A picture as large as one may be: 1600 each way, and close to 400,000 bytes. */
async function largest(page) {
  const drawn = await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1600, height: 1600 });
    const g = canvas.getContext('2d');
    for (let i = 0; i < 1600; i += 8) for (let j = 0; j < 1600; j += 8) ((g.fillStyle = `hsl(${(i * j) % 360} 80% ${(i * 7 + j * 3) % 100}%)`), g.fillRect(i, j, 8, 8));
    for (let quality = 0.95; quality > 0; quality -= 0.05) {
      const data = canvas.toDataURL('image/jpeg', quality).split(',')[1];
      if (data.length * 0.75 < 395_000) return data;
    }
  });
  // The browser puts a colour profile in, which the core does not take.
  const file = Buffer.from(drawn, 'base64');
  const parts = [file.subarray(0, 2)];
  let at = 2;
  for (; file[at + 1] !== 0xda; at += 2 + file.readUInt16BE(at + 2)) if (file[at + 1] < 0xe1 || file[at + 1] > 0xef) parts.push(file.subarray(at, at + 2 + file.readUInt16BE(at + 2)));
  return Buffer.concat([...parts, file.subarray(at)]).toString('base64');
}
