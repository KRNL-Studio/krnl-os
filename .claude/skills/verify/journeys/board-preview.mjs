/* A board's preview (KOB-83). While the canvas starts, the board page draws each card as a box from
   the board it already has. The preview must show at once, sit exactly where the canvas then draws
   each card (or the board jumps when the canvas takes over), and be gone once the canvas is ready.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-preview.mjs
   and again with --phone (390 px: no tool rail down the side, and more room kept for the bars). */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

const N = 60;
const FILLS = ['white', 'butter', 'sky', 'sage', 'blush', 'paper'];

function boardOf() {
  const cards = [];
  for (let i = 0; i < N; i++) {
    cards.push({
      id: `p${i}`,
      x: (i % 10) * 430 + (i % 3) * 17,
      y: Math.floor(i / 10) * 320 + (i % 4) * 11,
      width: { mode: 'fixed', value: i % 7 === 0 ? 300 : 380 },
      height: i % 9 === 0 ? { mode: 'fixed', value: 220 } : { mode: 'hug' },
      chrome: { background: i % 11 !== 5, border: i % 2 === 0, fill: FILLS[i % FILLS.length] },
      components: [
        { id: `h${i}`, kind: 'headline', text: `Card ${i + 1}` },
        { id: `t${i}`, kind: 'text', text: 'Some words, '.repeat(1 + (i % 5)) },
      ],
      children: [],
    });
  }
  return { id: 'previewboard', name: 'Preview', flow: false, links: [], arrows: [], cards };
}

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Preview', board: JSON.stringify(boardOf()) });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  // Where each box of the preview was on screen, the first frame it was drawn in.
  await page.addInitScript(() => {
    if (location.pathname.startsWith('/canvas/')) return;
    new MutationObserver((_, watch) => {
      const boxes = document.querySelectorAll('[data-board-preview] rect');
      if (!boxes.length) return;
      watch.disconnect();
      const layer = document.querySelector('[data-board-preview]');
      window.__preview = { at: performance.now(), clicks: getComputedStyle(layer).pointerEvents, rects: [...boxes].map((r) => r.getBoundingClientRect().toJSON()) };
    }).observe(document, { childList: true, subtree: true });
  });

  const open = async (id = boardId) => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${id}`));
    for (let i = 0; i < 400; i++) {
      const f = page.frames().find((x) => x.url().includes('/canvas/'));
      if (f && (await f.evaluate(() => !!(window.Atlas?.board?.cards.length && document.querySelector('#viewport [data-c]'))).catch(() => false))) {
        await page.waitForTimeout(400);
        return f;
      }
      await page.waitForTimeout(25);
    }
    throw new Error('the board did not open');
  };

  // 1. A first open: nothing measured yet, so hugging cards are drawn at the height they start at.
  let f = await open();
  let preview = await page.evaluate(() => window.__preview ?? null);
  expect(preview && preview.rects.length === N, 'the preview drew every card before the canvas was ready', preview?.rects.length);
  expect(await page.locator('[data-board-preview]').count() === 0, 'and is gone once the canvas is ready');

  // 2. Opened again, with the sizes the canvas measured: each box is where the canvas draws its card.
  f = await open();
  preview = await page.evaluate(() => window.__preview ?? null);
  expect(preview && preview.rects.length === N, 'the preview drew every card again');
  const frame = await page.locator('iframe[src^="/canvas/"]').boundingBox();
  const cards = await f.evaluate(
    (n) => Array.from({ length: n }, (_, i) => document.querySelector(`#viewport [data-c="p${i}"]`)?.getBoundingClientRect().toJSON() ?? null),
    N,
  );
  const off = [];
  for (let i = 0; i < N; i++) {
    const p = preview.rects[i], c = cards[i];
    if (!c) { off.push({ card: i, missing: true }); continue; }
    const d = Math.max(Math.abs(p.left - (c.left + frame.x)), Math.abs(p.top - (c.top + frame.y)), Math.abs(p.width - c.width), Math.abs(p.height - c.height));
    if (d > 1.5) off.push({ card: i, by: Math.round(d * 10) / 10, preview: [p.left, p.top, p.width, p.height].map(Math.round), canvas: [c.left + frame.x, c.top + frame.y, c.width, c.height].map(Math.round) });
  }
  expect(!off.length, 'every box of the preview is where the canvas draws its card, to a pixel and a half', off.slice(0, 5));
  await shot('board-preview-opened');

  // 3. Fit ends a tall board above the tool bar, wherever the bar sits at that width.
  const tall = { ...boardOf(), id: 'tallboard' };
  tall.cards = tall.cards.slice(0, 24).map((c, i) => ({ ...c, x: (i % 3) * 430, y: Math.floor(i / 3) * 320 }));
  const tallId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Tall', board: JSON.stringify(tall) });
  const size = page.viewportSize();
  for (const width of size.width < 641 ? [size.width] : [1600, 1300, 1160, 1000]) {
    await page.setViewportSize({ width, height: size.height });
    f = await open(tallId);
    const gap = await f.evaluate(() => {
      const cards = [...document.querySelectorAll('#viewport [data-c]')].map((c) => c.getBoundingClientRect().bottom);
      return Math.round(document.getElementById('tools').getBoundingClientRect().top - Math.max(...cards));
    });
    expect(gap >= 15, `at ${width} px the last card ends clear of the tool bar`, gap);
    if (width === 1300 || width === size.width) await shot(`board-fit-${width}`);
  }

  // 4. It never takes a click: the canvas under it has them from the start.
  expect(preview.clicks === 'none', 'nothing on the preview takes a click', preview.clicks);
  expect(!errors.length, 'no page errors', errors);
};
