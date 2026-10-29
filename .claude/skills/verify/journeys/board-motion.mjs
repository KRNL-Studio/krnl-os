/* Zooming and dragging a big board on a real graphics card (KOB-114, KOB-91).

   500 cards and 300 arrows, five of them on c0, in free placement. Three 5 s ctrl+wheel zooms from the
   fitted view, three at 100%, and three 5 s drags of c0 in a circle. A run passes when at most 1% of its
   frames took over 17.5 ms and none over 50 ms. requestAnimationFrame times are rounded to 0.1 ms, so a
   60 Hz refresh reads as 16.6 to 16.8 ms and a missed one as 33 ms or more: 17.5 ms is past the rounding
   and short of a missed refresh.

   Run it on up --built, with the installed Chrome on the graphics card:
     node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-motion.mjs --gpu
   Without --gpu, Chromium draws in software: the frame times are printed but do not fail the run. */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

const card = (id, x, y) => ({
  id,
  x,
  y,
  width: { mode: 'fixed', value: 300 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k1', kind: 'text', text: `Card ${id}. A clear note for the benchmark.` }],
  children: [],
});

function boardOf() {
  const cards = Array.from({ length: 500 }, (_, i) => card('c' + i, (i % 20) * 360, Math.floor(i / 20) * 160));
  const arrows = Array.from({ length: 300 }, (_, i) => ({ id: 'a' + i, from: { cardId: i < 5 ? 'c0' : 'c' + (i + 1) }, to: { cardId: 'c' + (i + 2) } }));
  return { id: 'motion', name: 'Motion', cards, arrows, links: [], flow: false, push: false };
}

const sorted = (a) => a.slice().sort((x, y) => x - y);
const summary = (a) => ({
  fps: Math.round((10000 * a.length) / a.reduce((x, y) => x + y, 0)) / 10,
  p95: sorted(a)[Math.floor(a.length * 0.95)],
  max: Math.max(...a),
  over17_5: a.filter((x) => x > 17.5).length,
  frames: a.length,
});

async function frames(f, during) {
  await f.evaluate(() => {
    window.motion = { on: true, gaps: [] };
    let prev;
    const tick = (t) => {
      if (!window.motion.on) return;
      if (prev !== undefined) window.motion.gaps.push(t - prev);
      prev = t;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await during();
  return summary(await f.evaluate(() => ((window.motion.on = false), window.motion.gaps)));
}

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Motion', board: JSON.stringify(boardOf()) });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  const cdp = await page.context().browser().newBrowserCDPSession();
  const { gpu } = await cdp.send('SystemInfo.getInfo');
  await cdp.detach();
  const onGpu = gpu.featureStatus?.gpu_compositing === 'enabled';
  console.log(onGpu ? 'drawing on the graphics card' : 'drawing in software: frame times are reported, not judged');
  const smooth = (run, what) => {
    console.log(what, JSON.stringify(run));
    if (!onGpu) return;
    expect(run.over17_5 <= run.frames / 100 && run.max <= 50, `${what}: at most 1% of frames over 17.5 ms, none over 50 ms`, run);
  };

  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
  await page.getByRole('button', { name: 'Present', exact: true }).waitFor();
  const f = page.frames().find((x) => x.url().includes('/canvas/'));
  await f.waitForFunction(() => window.Atlas?.board?.cards.length === 500 && document.querySelector('#viewport [data-c]'));
  await page.waitForTimeout(800);
  const frame = await page.locator('iframe[src^="/canvas/"]').boundingBox();
  const places = () => f.evaluate(() => JSON.stringify(Atlas.board.cards.map((c) => [c.id, c.x, c.y])));
  const before = await places();
  const at100 = () => f.evaluate(() => { camera.x = 80; camera.y = 100; camera.z = 1; camera.apply(); });

  // 1. Zoom in and out with ctrl+wheel, as a trackpad pinch sends it, turning back every 1.25 s.
  const input = await page.context().newCDPSession(page);
  for (const scale of ['fit', '100%']) {
    for (let run = 1; run <= 3; run++) {
      if (scale === 'fit') await f.getByRole('button', { name: 'Fit', exact: true }).click();
      else await at100();
      await page.waitForTimeout(600);
      const result = await frames(f, async () => {
        const start = Date.now();
        while (Date.now() - start < 5000) {
          const dir = Math.floor((Date.now() - start) / 1250) % 2 ? 1 : -1;
          await input.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: frame.x + 600, y: frame.y + 300, deltaX: 0, deltaY: dir * 2, modifiers: 2 });
          await page.waitForTimeout(12);
        }
      });
      smooth(result, `zoom at ${scale}, run ${run}`);
    }
  }
  await page.waitForTimeout(400);
  expect((await places()) === before, 'zooming moved no card');

  // 2. Drag c0, and its five arrows, in a circle. The point picked up stays under the pointer.
  for (let run = 1; run <= 3; run++) {
    await page.waitForTimeout(2200); // the last drag's save
    await at100();
    await page.waitForTimeout(300);
    let box = await f.locator('[data-c="c0"]').boundingBox();
    await page.mouse.click(box.x + 15, box.y + 15);
    await page.waitForTimeout(300);
    box = await f.locator('[data-c="c0"]').boundingBox();
    const px = box.x + 15, py = box.y + 12;
    await page.mouse.move(px, py);
    await page.mouse.down();
    let off = 0;
    const result = await frames(f, async () => {
      const start = Date.now();
      for (let n = 1; Date.now() - start < 5000; n++) {
        const t = ((Date.now() - start) / 5000) * 2 * Math.PI;
        const mx = px + 100 * Math.sin(t), my = py + 90 * Math.sin(t);
        await page.mouse.move(mx, my);
        if (n % 50 === 0) {
          const r = await f.locator('[data-c="c0"]').boundingBox();
          off = Math.max(off, Math.hypot(r.x + 15 - mx, r.y + 12 - my));
        }
        await page.waitForTimeout(12);
      }
    });
    const attached = await f.evaluate(() => {
      const c = Atlas.card('c0');
      return ['a0', 'a1', 'a2', 'a3', 'a4'].filter((id) => {
        const [x, y] = (document.querySelector(`#wires path[data-arrow="${id}"]`)?.getAttribute('d')?.match(/-?[\d.]+/g) ?? []).map(Number);
        return x >= c.x - 30 && x <= c.x + c._w + 30 && y >= c.y - 30 && y <= c.y + c._h + 30;
      }).length;
    });
    await page.mouse.up();
    smooth(result, `drag, run ${run}`);
    expect(off <= 2, `drag, run ${run}: the card stayed under the pointer`, off);
    expect(attached === 5, `drag, run ${run}: all five arrows start on the card`, attached);
  }
  await shot('board-motion');
  expect(!errors.length, 'no page errors', errors);
};
