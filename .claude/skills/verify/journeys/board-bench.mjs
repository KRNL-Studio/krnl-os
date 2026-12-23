import fs from 'node:fs';
import path from 'node:path';

/* Boards speed benchmark (KOB-75). Builds three boards through the API and measures, in the
   canvas frame, what a person feels: how long a board takes to open, whether panning, zooming
   and dragging keep up with the screen, how long a click, a keystroke and a new card take.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-bench.mjs
   BENCH_SIZES=200,500 picks boards (default 200,500,2000). BENCH_RUNS=3 repeats each measure.
   Results print as JSON and are saved next to the screenshots as board-bench-<time>.json.

   Open times on an instance started with `up --built`: the dev server sends the app as hundreds of
   separate modules, which took about 700ms of every open and is nothing a person waits for (KOB-83).
   `openWarmMs` is navigation to the first painted frame with the canvas's cards; `firstViewWarmMs`
   is navigation to the first frame with the board on screen at all, the preview the page draws
   while the canvas starts.

   Frame times come from requestAnimationFrame inside the canvas frame, in Playwright's headless
   Chromium on this machine. They show main-thread jank, which is what makes a canvas feel slow;
   they are not a GPU measurement. Compare runs on the same machine only. */

const SIZES = (process.env.BENCH_SIZES || '200,500,2000').split(',').map(Number);
const RUNS = Number(process.env.BENCH_RUNS || 3);
const ARROWS = { 200: 0, 500: 300, 2000: 600 };

const TEXTS = [
  'Short note.',
  'A card with a sentence or two in it, the way most notes on a real board read.',
  'Longer thinking that wraps over several lines: what the customer said, what we tried, and what we will try next week if it does not work.',
];

function boardOf(n) {
  const cols = Math.ceil(Math.sqrt(n * 1.6));
  const cards = [];
  for (let i = 0; i < n; i++) {
    const col = i % cols, row = Math.floor(i / cols);
    cards.push({
      id: `b${i}`, x: col * 460, y: row * 300,
      width: { mode: 'fixed', value: 380 }, height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: ['white', 'butter', 'sky', 'sage', 'blush'][i % 5] },
      components: [
        { id: `t${i}`, kind: 'headline', text: `Card ${i + 1}` },
        { id: `x${i}`, kind: 'text', text: TEXTS[i % TEXTS.length] },
      ],
      children: [],
    });
  }
  const arrows = [];
  const want = ARROWS[n] ?? Math.round(n * 0.6);
  // Neighbours along a row, then down a column, so routes stay short like a real board's.
  for (let i = 0; arrows.length < want && i < n; i++) {
    if ((i + 1) % cols !== 0 && i + 1 < n) arrows.push({ id: `a${arrows.length}`, from: { cardId: `b${i}` }, to: { cardId: `b${i + 1}` } });
    if (arrows.length < want && i + cols < n && i % 3 === 0) arrows.push({ id: `a${arrows.length}`, from: { cardId: `b${i}` }, to: { cardId: `b${i + cols}` } });
  }
  // Free placement: the benchmark measures the canvas, not the automatic layout.
  return { id: `bench${n}`, name: `Bench ${n}`, theme: 'brutalist', flow: false, links: [], arrows, cards };
}

const pct = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10;
};
// Wheel input can add frames between screen refreshes, so `fps` can read over 60: judge it beside `over16` and `worst`.
const frameStats = (intervals) => ({
  frames: intervals.length,
  fps: intervals.length ? Math.round((intervals.length / intervals.reduce((a, b) => a + b, 0)) * 10000) / 10 : null,
  over16: intervals.length ? Math.round((intervals.filter((d) => d > 16.7 * 1.5).length / intervals.length) * 1000) / 10 : null,
  over50: intervals.filter((d) => d > 50).length,
  worst: Math.round(Math.max(0, ...intervals)),
  p95: pct(intervals, 95),
});
const median = (xs) => pct(xs, 50);

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const frameOf = () => page.frames().find((f) => f.url().includes('/canvas/'));
  const results = { at: new Date().toISOString(), runs: RUNS, boards: {} };

  // When the board page's preview of the cards is first painted, from navigation, in the page.
  await page.addInitScript(() => {
    if (location.pathname.startsWith('/canvas/')) return;
    new MutationObserver((_, watch) => {
      if (!document.querySelector('[data-board-preview] rect')) return;
      watch.disconnect();
      requestAnimationFrame(() => { window.__firstView = performance.now(); });
    }).observe(document, { childList: true, subtree: true });
  });

  const open = async (route) => {
    const t0 = Date.now();
    await page.goto(route);
    for (let i = 0; i < 400; i++) {
      const f = frameOf();
      const ready = f && (await f.evaluate(() => !!(window.Atlas && Atlas.board && Atlas.board.cards.length && document.querySelector('#viewport [data-c]'))).catch(() => false));
      if (ready) {
        // The first painted frame after the cards exist.
        await f.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const ms = Date.now() - t0;
        const firstView = await page.evaluate(() => window.__firstView ?? null);
        return { frame: f, ms, firstView: firstView === null ? null : Math.round(firstView) };
      }
      await page.waitForTimeout(25);
    }
    throw new Error('the board did not open');
  };

  /** Records frame intervals inside the canvas while `drive` runs. */
  const frames = async (f, drive) => {
    await f.evaluate(() => {
      window.__bench = { last: performance.now(), d: [], on: true };
      const tick = (t) => {
        const b = window.__bench;
        if (!b.on) return;
        b.d.push(t - b.last);
        b.last = t;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await drive();
    return f.evaluate(() => {
      window.__bench.on = false;
      return window.__bench.d.slice(1);
    });
  };

  for (const n of SIZES) {
    const r = (results.boards[n] = {});
    const board = boardOf(n);
    const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: board.name, board: JSON.stringify(board) });
    const route = url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`);

    // Open: cold is the first load of this board in this browser, warm the ones after it.
    const opens = [], views = [];
    let f;
    for (let i = 0; i < RUNS + 1; i++) {
      const o = await open(route);
      opens.push(o.ms);
      views.push(o.firstView);
      f = o.frame;
    }
    r.openColdMs = opens[0];
    r.openWarmMs = median(opens.slice(1));
    r.firstViewColdMs = views[0];
    r.firstViewWarmMs = views.slice(1).includes(null) ? null : median(views.slice(1));
    r.mountedCards = await f.evaluate(() => document.querySelectorAll('#viewport [data-c]').length);
    r.arrows = board.arrows.length;

    const box = await page.locator('iframe[src^="/canvas/"]').boundingBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;

    // Pan and zoom: wheel to pan, ctrl+wheel to zoom, as a trackpad sends them.
    const pz = [];
    for (let i = 0; i < RUNS; i++) {
      const d = await frames(f, async () => {
        await page.mouse.move(cx, cy);
        for (let s = 0; s < 60; s++) {
          await page.mouse.wheel(s % 20 < 10 ? 18 : -18, 12);
          await page.waitForTimeout(16);
        }
        await page.keyboard.down('Control');
        for (let s = 0; s < 60; s++) {
          await page.mouse.wheel(0, s < 30 ? 8 : -8);
          await page.waitForTimeout(16);
        }
        await page.keyboard.up('Control');
      });
      pz.push(...d);
    }
    r.panZoom = frameStats(pz);

    // Put a card in the middle of the screen for the pointer measures.
    await f.evaluate(() => {
      const c = Atlas.card('b0');
      camera.z = 1;
      camera.x = innerWidth / 2 - c.x - 190;
      camera.y = innerHeight / 2 - c.y - 60;
      camera.apply();
    });
    await page.waitForTimeout(300);
    const cardBox = async (id) => {
      const rect = await f.evaluate((cid) => {
        const el = document.querySelector(`#viewport [data-c="${cid}"]`);
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: b.x, y: b.y, w: b.width, h: b.height };
      }, id);
      return rect && { x: box.x + rect.x, y: box.y + rect.y, w: rect.w, h: rect.h };
    };

    // Click to select: from the pointer going down on a card (the event's own time) to the next
    // frame, timed inside the page. Timing it from here added two of Playwright's round trips.
    // A click must leave every other card's element alone: mark card C's and look for it after.
    await f.evaluate(() => { window.__other = document.querySelector('#viewport [data-c="b2"]'); });
    const clicks = [];
    for (let i = 0; i < RUNS * 2 + 1; i++) {
      const id = i % 2 ? 'b0' : 'b1';
      const b = await cardBox(id);
      if (!b) break;
      await f.evaluate(() => {
        window.__click = null;
        document.addEventListener('pointerdown', (e) => {
          const at = e.timeStamp;
          requestAnimationFrame(() => { window.__click = performance.now() - at; });
        }, { once: true, capture: true });
      });
      await page.mouse.click(b.x + 12, b.y + 6);
      const ms = await f.waitForFunction(() => window.__click, null, { timeout: 5000 }).then((h) => h.jsonValue());
      // The first click warms the page up; a person's every click after it is what counts.
      if (i) clicks.push(ms);
      await page.waitForTimeout(150);
    }
    r.clickToFrameMs = { median: median(clicks), worst: Math.round(Math.max(0, ...clicks)) };
    r.clicksKeptOtherCards = await f.evaluate(() => !!window.__other && window.__other === document.querySelector('#viewport [data-c="b2"]'));

    // Drag a card that has arrows attached.
    const drags = [];
    for (let i = 0; i < RUNS; i++) {
      const b = await cardBox('b0');
      if (!b) break;
      const sx = b.x + 40, sy = b.y + 8;
      const d = await frames(f, async () => {
        await page.mouse.move(sx, sy);
        await page.mouse.down();
        for (let s = 1; s <= 60; s++) {
          await page.mouse.move(sx + s * 3, sy + Math.sin(s / 6) * 40);
          await page.waitForTimeout(16);
        }
        await page.mouse.up();
      });
      drags.push(...d);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    }
    r.drag = frameStats(drags);

    // Typing: keydown until the next painted frame, in a card's text. The drags moved b0, so
    // bring it back to the middle first.
    await f.evaluate(() => {
      const c = Atlas.card('b0');
      camera.x = innerWidth / 2 - c.x - 190;
      camera.y = innerHeight / 2 - c.y - 60;
      camera.apply();
    });
    await page.waitForTimeout(300);
    const b0 = await cardBox('b0');
    if (b0) {
      await page.mouse.click(b0.x + 40, b0.y + 8);
      await page.waitForTimeout(150);
      // A selected card's text is editable: click into it as a person would.
      const fl = page.frameLocator('iframe[src^="/canvas/"]');
      await fl.locator('[data-c="b0"] [data-k="x0"] [contenteditable]').first().click();
      await page.waitForTimeout(150);
      await page.keyboard.press('End');
      await f.evaluate(() => {
        window.__keys = [];
        document.addEventListener('keydown', () => {
          const t = performance.now();
          requestAnimationFrame(() => window.__keys.push(performance.now() - t));
        }, true);
      });
      await page.keyboard.type(' typing a sentence to see whether the canvas keeps up', { delay: 45 });
      await page.waitForTimeout(300);
      const keys = await f.evaluate(() => window.__keys);
      r.keystrokeMs = { p95: pct(keys, 95), worst: Math.round(Math.max(0, ...keys)), count: keys.length };
      r.typingLanded = await f.evaluate(() => (Atlas.component('b0', 'x0')?.text || '').includes('keeps up')
        || (document.querySelector('[data-c="b0"]')?.innerText || '').includes('keeps up'));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
    }

    // Double-click empty canvas to a caret in the new card.
    const creates = [];
    for (let i = 0; i < RUNS; i++) {
      await f.evaluate((run) => {
        // Somewhere with no card: above the top row, and clear of the cards made by earlier runs.
        camera.x = innerWidth / 2 - run * 700; camera.y = innerHeight - 40; camera.apply();
      }, i);
      await page.waitForTimeout(150);
      await f.evaluate(() => {
        // Chrome reports detail 0 on pointerdown, so count the presses: the second is the double-click.
        window.__dbl = 0;
        let presses = 0;
        const count = () => { if (++presses === 2) { window.__dbl = performance.now(); document.removeEventListener('pointerdown', count, true); } };
        document.addEventListener('pointerdown', count, true);
      });
      await page.mouse.dblclick(cx, box.y + 120);
      const ms = await f.evaluate(() => new Promise((res) => {
        const t0 = performance.now();
        const look = () => {
          const a = document.activeElement;
          if (a && a.isContentEditable) return requestAnimationFrame(() => res(performance.now() - (window.__dbl || t0)));
          if (performance.now() - t0 > 3000) return res(-1);
          requestAnimationFrame(look);
        };
        look();
      }));
      creates.push(ms);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    }
    r.createToCaretMs = { median: median(creates.filter((x) => x >= 0)), failed: creates.filter((x) => x < 0).length, each: creates };

    await shot(`board-bench-${n}`);
  }

  const file = path.join(state.evidence, `board-bench-${results.at.replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(state.evidence, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ benchFile: file, ...results }, null, 2));
};
