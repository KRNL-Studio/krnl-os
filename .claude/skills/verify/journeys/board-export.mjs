import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/* Downloading a board as a PNG or a PDF (KOB-108). A board with text, a decision diamond, an arrow with a
   label, an uploaded picture and a card far off to the side. Canvas actions saves the whole board as a PNG
   and as a PDF, then the two selected cards alone. Each file is opened and checked: its name and size, the
   board's colour in its corners (no tool rail or panel), the picture's colour where the picture is, ink
   where the far card is, and none of the selected card's handles. pdfinfo reads the PDF's one page, and
   pdftoppm draws it for a look. After each download the canvas is as it was: the same card selected.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-export.mjs
   and again with --phone. */

const card = (id, x, y, text, more = {}) => ({
  id,
  x,
  y,
  width: { mode: 'fixed', value: 300 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: `t${id}`, kind: 'text', text }],
  children: [],
  ...more,
});

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1280) < 640;
  const tag = phone ? '-phone' : '';
  const out = process.env.ATLAS_VERIFY_OUT || path.resolve(import.meta.dirname, '../../../../.verify/evidence');
  fs.mkdirSync(out, { recursive: true });

  // A picture of four coloured blocks, drawn by the browser: the export must carry it.
  await page.goto(url('/'));
  const png = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 160;
      c.height = 100;
      const g = c.getContext('2d');
      for (const [x, y, colour] of [[0, 0, '#e5262b'], [80, 0, '#1f6fe5'], [0, 50, '#1f6fe5'], [80, 50, '#e5262b']]) {
        g.fillStyle = colour;
        g.fillRect(x, y, 80, 50);
      }
      return c.toDataURL('image/png').split(',')[1];
    }),
    'base64',
  );
  const name = `Launch map ${Date.now().toString(36)}`;
  const boardId = await rpc('mutation', 'boards:create', {
    workspaceId,
    projectId,
    name,
    board: JSON.stringify({
      id: 'ex1',
      name,
      flow: false,
      links: [],
      arrows: [{ id: 'w1', from: { cardId: 'A' }, to: { cardId: 'B' }, label: 'when signed off' }],
      cards: [
        card('A', 0, 0, 'Venue booked'),
        card('B', 40, 300, 'Ship it?', {
          width: { mode: 'fixed', value: 220 },
          height: { mode: 'fixed', value: 150 },
          chrome: { background: true, border: true, fill: 'white', shape: 'diamond' },
        }),
        {
          ...card('C', 520, 0, 'Floor plan'),
          components: [
            { id: 'tc', kind: 'text', text: 'Floor plan' },
            { id: 'ic', kind: 'image', media: `${createHash('sha256').update(png).digest('hex')}.png` },
          ],
        },
        card('D', 2600, 1500, 'Far corner note'),
      ],
    }),
  });
  const upload = new URL(await rpc('mutation', 'boards:uploadUrl', { boardId }));
  const stored = await (await fetch(`${state.url}${upload.pathname}${upload.search}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png })).json();
  await rpc('mutation', 'boards:addMedia', { boardId, name: `${createHash('sha256').update(png).digest('hex')}.png`, storageId: stored.storageId });

  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
  let f = null;
  for (let i = 0; i < 300 && !f; i++) {
    const x = page.frames().find((y) => y.url().includes('/canvas/'));
    if (x && (await x.evaluate(() => !!document.querySelector('#viewport [data-c="C"] img')?.complete).catch(() => false))) f = x;
    else await page.waitForTimeout(50);
  }
  if (!f) throw new Error('the board did not open with its picture');
  await page.waitForTimeout(400);
  // A card selected, so its handles and outline are on screen: none of them may reach the file.
  await f.evaluate(() => Atlas.select('A', null));
  await page.waitForTimeout(200);
  const before = await f.evaluate(() => ({ sel: Atlas.sel.cardId, mounted: document.querySelectorAll('#viewport > [data-c]').length, handles: document.querySelectorAll('#viewport .rz').length }));
  assert.ok(before.handles > 0, 'the selected card shows no handles to begin with');

  const actions = page.getByRole('button', { name: 'Canvas actions' });
  const save = async (item, file) => {
    if (phone) await actions.tap();
    else await actions.click();
    const menu = page.getByRole('menu');
    await menu.waitFor();
    if (item.includes('selection')) await shot(`board-export-menu${tag}`);
    const got = page.waitForEvent('download');
    await menu.getByRole('menuitem', { name: item, exact: true }).click();
    const d = await got;
    const where = path.join(out, `${new Date().toISOString().replace(/[:.]/g, '-')}-${file}${tag}${path.extname(d.suggestedFilename())}`);
    await d.saveAs(where);
    await page.getByText(/^Downloaded /).first().waitFor();
    console.log('saved', where);
    return { where, name: d.suggestedFilename() };
  };
  // What the canvas thinks the region is, to check the file against.
  const region = (which) =>
    f.evaluate((w) => {
      const s = Atlas.exportScene(w);
      Atlas.exportDone();
      return s;
    }, which);
  // Read a picture's pixels in the browser: its size, and the colour at points given as fractions of it.
  const look = (file, points) =>
    page.evaluate(
      async ({ data, points }) => {
        // Through an <img>: the page's Content-Security-Policy lets it load a data: URL, and not fetch one.
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        const c = new OffscreenCanvas(img.width, img.height);
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        const at = ([fx, fy]) => [...g.getImageData(Math.min(img.width - 1, Math.round(fx * img.width)), Math.min(img.height - 1, Math.round(fy * img.height)), 1, 1).data];
        // Ink: how many pixels in a box differ from the corner's colour.
        const bg = at([0, 0]);
        const ink = ([fx0, fy0, fx1, fy1]) => {
          const x0 = Math.round(fx0 * img.width), y0 = Math.round(fy0 * img.height);
          const w = Math.max(1, Math.round((fx1 - fx0) * img.width)), h = Math.max(1, Math.round((fy1 - fy0) * img.height));
          const d = g.getImageData(x0, y0, w, h).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 60) n++;
          return n;
        };
        // Pixels in the colour of a selection outline or handle (--ring), outside the uploaded picture, whose
        // red and blue blocks blend into something close to it where they meet.
        const ringish = () => {
          const d = g.getImageData(0, 0, img.width, img.height).data;
          const [px0, py0, px1, py1] = points.skip ?? [2, 2, 2, 2];
          let n = 0;
          for (let i = 0; i < d.length; i += 4) {
            const x = (i / 4) % img.width, y = Math.floor(i / 4 / img.width);
            if (x >= px0 * img.width && x <= px1 * img.width && y >= py0 * img.height && y <= py1 * img.height) continue;
            if (Math.abs(d[i] - points.ring[0]) + Math.abs(d[i + 1] - points.ring[1]) + Math.abs(d[i + 2] - points.ring[2]) < 40) n++;
          }
          return n;
        };
        return {
          width: img.width,
          height: img.height,
          corners: [at([0, 0]), at([0.999, 0]), at([0, 0.999]), at([0.999, 0.999])],
          colours: (points.colours ?? []).map(at),
          ink: (points.ink ?? []).map(ink),
          ring: ringish(),
        };
      },
      { data: fs.readFileSync(file).toString('base64'), points },
    );
  const background = await f.evaluate(() => {
    const c = document.createElement('canvas').getContext('2d');
    c.fillStyle = getComputedStyle(document.body).backgroundColor;
    c.fillRect(0, 0, 1, 1);
    return [...c.getImageData(0, 0, 1, 1).data];
  });
  /* The ring is a neutral grey in the app's look, close to the ink of words and arrows, so
     counting its colour counted the board's own text. For this check the ring is a colour nothing on the
     board is drawn in: a selection outline or handle that reached the file shows up as that colour. */
  const ring = await f.evaluate(() => {
    document.documentElement.style.setProperty('--ring', '#ff00ff');
    const c = document.createElement('canvas').getContext('2d');
    c.fillStyle = getComputedStyle(document.body).getPropertyValue('--ring').trim();
    c.fillRect(0, 0, 1, 1);
    return [...c.getImageData(0, 0, 1, 1).data];
  });
  const near = (a, b, by = 12) => a.slice(0, 3).every((v, i) => Math.abs(v - b[i]) <= by);
  const cards = await f.evaluate(() => Object.fromEntries(Atlas.board.cards.map((c) => [c.id, { x: c.x, y: c.y, w: c._w, h: c._h }])));
  const picture = await f.evaluate(() => {
    const r = document.querySelector('#viewport [data-c="C"] img').getBoundingClientRect();
    const tl = camera.toBoard(r.left, r.top), br = camera.toBoard(r.right, r.bottom);
    return { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
  });

  /* ---- the whole board as a PNG */
  const whole = await region('board');
  assert.ok(whole.x <= -30 && whole.x + whole.width >= cards.D.x + cards.D.w + 30, 'the region does not reach the far card', whole);
  const rel = (s, x, y) => [(x - s.x) / s.width, (y - s.y) / s.height];
  const pngFile = await save('Download as PNG', 'board-export');
  assert.equal(pngFile.name, `${name}.png`, 'the file is not named after the board');
  assert.deepEqual([...fs.readFileSync(pngFile.where).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'the file is not a PNG');
  const red = rel(whole, picture.x + picture.w * 0.25, picture.y + picture.h * 0.25);
  const blue = rel(whole, picture.x + picture.w * 0.75, picture.y + picture.h * 0.25);
  const d0 = rel(whole, cards.D.x, cards.D.y), d1 = rel(whole, cards.D.x + cards.D.w, cards.D.y + cards.D.h);
  const p0 = rel(whole, picture.x - 4, picture.y - 4), p1 = rel(whole, picture.x + picture.w + 4, picture.y + picture.h + 4);
  // The arrow runs from the bottom of A to the top of B: ink in the gap between them.
  const g0 = rel(whole, cards.A.x, cards.A.y + cards.A.h + 8), g1 = rel(whole, cards.A.x + cards.A.w, cards.B.y - 8);
  const a = await look(pngFile.where, { ring, skip: [...p0, ...p1], colours: [red, blue], ink: [[d0[0], d0[1], d1[0], d1[1]], [...g0, ...g1]] });
  assert.ok(Math.abs(a.width / a.height - whole.width / whole.height) < 0.01, 'the picture is not the shape of the board', { a, whole });
  assert.ok(a.width >= whole.width, 'the picture is smaller than the board at 100%', { width: a.width, board: whole.width });
  assert.ok(a.corners.every((c) => near(c, background)), 'a corner is not the board: something around it was drawn', { corners: a.corners, background });
  assert.ok(near(a.colours[0], [229, 38, 43], 30) && near(a.colours[1], [31, 111, 229], 30), 'the uploaded picture is not in the file', a.colours);
  assert.ok(a.ink[0] > 200, 'the far card is not in the file', a.ink);
  assert.ok(a.ink[1] > 100, 'the arrow and its label are not in the file', a.ink);
  assert.equal(a.ring, 0, 'a selection handle or outline is in the file');
  const after = await f.evaluate(() => ({ sel: Atlas.sel.cardId, mounted: document.querySelectorAll('#viewport > [data-c]').length, handles: document.querySelectorAll('#viewport .rz').length, exporting: document.body.classList.contains('exporting') }));
  assert.deepEqual(after, { ...before, exporting: false }, 'the canvas is not as it was after the download');

  /* ---- the whole board as a PDF */
  const pdfFile = await save('Download as PDF', 'board-export');
  assert.equal(pdfFile.name, `${name}.pdf`, 'the PDF is not named after the board');
  const info = execFileSync('pdfinfo', [pdfFile.where], { encoding: 'utf8' });
  assert.match(info, /^Pages:\s+1$/m, 'the PDF does not have one page');
  assert.match(info, new RegExp(`^Title:\\s+${name}$`, 'm'), 'the PDF is not titled with the board name');
  const [, pw, ph] = info.match(/^Page size:\s+([\d.]+) x ([\d.]+) pts/m);
  assert.ok(Math.abs(Number(pw) - whole.width * 0.75) < 1 && Math.abs(Number(ph) - whole.height * 0.75) < 1, 'the page is not the board at three quarters of a point a pixel', { pw, ph, whole });
  const drawn = pdfFile.where.replace(/\.pdf$/, '');
  execFileSync('pdftoppm', ['-png', '-r', '72', '-singlefile', pdfFile.where, drawn]);
  const p = await look(`${drawn}.png`, { ring, colours: [red, blue], ink: [[d0[0], d0[1], d1[0], d1[1]], [...g0, ...g1]] });
  assert.ok(near(p.colours[0], [229, 38, 43], 30) && near(p.colours[1], [31, 111, 229], 30), 'the picture is not on the PDF page', p.colours);
  assert.ok(p.ink[0] > 50 && p.ink[1] > 20 && p.corners.every((c) => near(c, background)), 'the PDF page is not the board', p);

  /* ---- the two selected cards alone */
  await f.evaluate(() => Atlas.pick(['A', 'B']));
  await page.waitForTimeout(200);
  const pair = await region('selection');
  assert.ok(pair.x + pair.width < cards.C.x, 'the selection region reaches the picture card', pair);
  const selFile = await save('Download selection as PNG', 'board-export-selection');
  const s = await look(selFile.where, { ring, colours: [], ink: [[0.1, 0.05, 0.9, 0.3]] });
  assert.ok(Math.abs(s.width / s.height - pair.width / pair.height) < 0.01, 'the selection picture is not the shape of the two cards', { s, pair });
  assert.ok(s.ink[0] > 200 && s.ring === 0, 'the selected cards are not drawn, or their outlines are', s);
  assert.deepEqual(await f.evaluate(() => [...Atlas.picked].sort()), ['A', 'B'], 'the selection was lost by the download');
  await shot(`board-export${tag}`);
};
