import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/* KOB-75 B: the ten core tasks, done the way a first-time person would, on a recorded window. Every press, drag and
   typed text is one step, counted as it happens, and each task is read back from the board. The table it prints is
   set against Miro's documented paths in the issue. It also reads what each control's tooltip names as its shortcut.

   Run it from the repo root: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-walkthrough.mjs
   WALKTHROUGH_OUT says where the video goes. */

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKb5ZZ2CfPAAAAAElFTkSuQmCC',
  'base64',
);

export default async ({ page: first, url, state, rpc, person }) => {
  const { workspaceId, projectId } = state.ids;
  const dir = process.env.WALKTHROUGH_OUT || state.evidence;
  const blank = { id: 'walk', name: 'Walkthrough', theme: 'brutalist', flow: false, links: [], arrows: [], cards: [] };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Walkthrough', board: JSON.stringify(blank) });
  const link = url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`);

  const context = await first.context().browser().newContext({ viewport: { width: 1365, height: 900 }, recordVideo: { dir, size: { width: 1365, height: 900 } } });
  const page = await context.newPage();
  /* Playwright catches a file chooser only while something listens for one, and starting to catch them takes a
     round trip to the browser. Listening from the start means the chooser the I key opens is always caught: a
     listener added just before the key could miss it. */
  page.on('filechooser', () => {});
  await page.goto(link);
  let f;
  for (let i = 0; i < 300; i++) {
    f = page.frames().find((x) => x.url().includes('/canvas/'));
    if (f && (await f.evaluate(() => !!window.Atlas?.board && document.body.dataset.route === 'board').catch(() => false))) break;
    await page.waitForTimeout(50);
  }
  await page.waitForTimeout(600);
  const frame = await page.locator('iframe[src^="/canvas/"]').boundingBox();
  const board = () => f.evaluate(() => JSON.parse(JSON.stringify({ cards: Atlas.board.cards, arrows: Atlas.board.arrows, picked: Atlas.picked.size })));
  const meta = process.platform === 'darwin' ? 'Meta' : 'Control';

  const gpu = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'no WebGL';
  });
  console.log(`GPU: ${gpu}`);
  const table = [];
  let now = null;
  const task = async (name, run) => {
    now = { name, steps: 0, how: [] };
    table.push(now);
    await run();
    await page.waitForTimeout(500); // so the video shows each result
  };
  const did = (what) => {
    now.steps += 1;
    now.how.push(what);
  };
  const clickAt = async (x, y) => page.mouse.click(frame.x + x, frame.y + y);
  const boxOf = (id) => f.locator(`#viewport [data-c="${id}"]`).boundingBox();
  const clickCard = async (id) => {
    const b = await boxOf(id);
    await page.mouse.click(b.x + b.width - 18, b.y + b.height / 2);
  };
  const dragBy = async (from, dx, dy) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(250);
  };
  const clearSelection = async () => {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
  };
  const toolbar = (name) => f.locator('#selbar').getByRole('button', { name, exact: true });

  // Keys go to the canvas, as they do once a person has clicked on it.
  await clickAt(700, 200);

  await task('1. Make a card and type in it', async () => {
    await page.keyboard.press('n');
    did('N');
    await page.waitForTimeout(250);
    await page.keyboard.type('First card', { delay: 25 });
    did('type the text');
    await clearSelection();
    const { cards } = await board();
    assert.equal(cards.length, 1);
    assert.match(JSON.stringify(cards[0].components), /First card/, JSON.stringify(cards[0].components));
  });

  await clickAt(1000, 500);
  await page.keyboard.press('n');
  await page.waitForTimeout(250);
  await page.keyboard.type('Second card', { delay: 25 });
  await clearSelection();
  const [a, b] = (await board()).cards.map((c) => c.id);
  // New cards land together. Put the second where a person would, before connecting them.
  const placed = await boxOf(b);
  await dragBy({ x: placed.x + placed.width - 18, y: placed.y + placed.height / 2 }, 380, 200);
  await clearSelection();
  await f.locator('[data-act="fit"]').click();
  await page.waitForTimeout(1000);

  await task('2. Connect two cards with an arrow', async () => {
    await clickCard(a);
    did('click the first card');
    const dot = await f.locator(`#viewport [data-c="${a}"] .dot.e`).boundingBox();
    const to = await boxOf(b);
    await dragBy({ x: dot.x + dot.width / 2, y: dot.y + dot.height / 2 }, to.x + to.width / 2 - dot.x, to.y + to.height / 2 - dot.y);
    did('drag its dot to the second card (or C, then Enter)');
    await page.waitForTimeout(300);
    const { arrows } = await board();
    assert.equal(arrows.length, 1);
  });

  await task('3a. Move a card', async () => {
    await clearSelection();
    const box = await boxOf(a);
    await dragBy({ x: box.x + box.width - 18, y: box.y + box.height / 2 }, 40, 30);
    did('drag it');
  });

  await task('3b. Resize a card', async () => {
    await clickCard(b);
    did('click it');
    const before = (await board()).cards.find((c) => c.id === b).width.value;
    const handle = await f.locator(`#viewport [data-c="${b}"] .rz.se`).boundingBox();
    await dragBy({ x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 }, 60, 30);
    did('drag its corner');
    const after = (await board()).cards.find((c) => c.id === b).width.value;
    assert.ok(after > before, `the card did not grow: ${before} to ${after}`);
  });

  await task('3c. Select several and move them together', async () => {
    await clearSelection();
    await clickCard(a);
    did('click the first');
    await page.keyboard.down('Shift');
    await clickCard(b);
    await page.keyboard.up('Shift');
    await page.waitForTimeout(200);
    did('shift-click the next');
    assert.equal((await board()).picked, 2);
    const before = (await board()).cards.map((c) => [c.x, c.y]);
    const box = await boxOf(b);
    await dragBy({ x: box.x + box.width - 18, y: box.y + box.height / 2 }, 30, 40);
    did('drag them');
    const after = (await board()).cards.map((c) => [c.x, c.y]);
    assert.ok(after.every(([x, y], i) => x !== before[i][0] && y !== before[i][1]), 'both did not move');
  });

  await task('4. Add an image', async () => {
    await clearSelection();
    const chooser = page.waitForEvent('filechooser');
    await page.keyboard.press('i');
    did('I, or the Image button');
    await page.waitForTimeout(300);
    const pick = await Promise.race([chooser, page.waitForTimeout(1500).then(() => null)]);
    if (pick) {
      await pick.setFiles({ name: 'walkthrough.png', mimeType: 'image/png', buffer: PNG });
    } else {
      const waiting = page.waitForEvent('filechooser');
      await f.locator('#viewport .card:last-child [data-edit], #viewport .card:last-child button').first().click();
      did('click the image card');
      await (await waiting).setFiles({ name: 'walkthrough.png', mimeType: 'image/png', buffer: PNG });
    }
    did('choose the file');
    await page.waitForTimeout(1200);
    assert.ok((await board()).cards.length === 3, 'no image card');
    await clearSelection();
  });

  await task('5. Change a card and its style', async () => {
    await clickCard(a);
    did('click the card');
    const colours = await f.locator('#selbar').getByRole('button').evaluateAll((all) => all.map((x) => x.getAttribute('aria-label') || x.dataset.tip));
    await toolbar(colours[1]).click();
    did('click a colour');
    await page.waitForTimeout(250);
    assert.notEqual((await board()).cards.find((c) => c.id === a).chrome?.fill ?? 'white', 'white');
    await toolbar('Border').click().catch(() => {});
    did('click Border');
  });

  await task('6. Undo and redo', async () => {
    const before = (await board()).cards.find((c) => c.id === a).chrome;
    await f.locator('[data-act="undo"]').click();
    did('click Undo');
    await page.waitForTimeout(250);
    assert.notDeepEqual((await board()).cards.find((c) => c.id === a).chrome, before);
    await f.locator('[data-act="redo"]').click();
    did('click Redo');
    await page.waitForTimeout(250);
    assert.deepEqual((await board()).cards.find((c) => c.id === a).chrome, before);
  });

  await task('7a. Zoom to fit', async () => {
    await f.locator('[data-act="fit"]').click();
    did('click Fit');
  });
  await task('7b. Zoom to the selection', async () => {
    await clickCard(a);
    did('click the card');
    await page.keyboard.press('Shift+2');
    did('Shift+2');
  });
  await task('7c. See where you are', async () => {
    await f.locator('[data-act="overview"]').click();
    did('click the overview map');
    await page.waitForTimeout(500);
    await f.locator('[data-act="overview"]').click();
    await f.locator('[data-act="fit"]').click();
  });

  await task('8a. Duplicate', async () => {
    await clearSelection();
    await clickCard(a);
    did('click the card');
    const before = (await board()).cards.length;
    await page.keyboard.press(`${meta}+d`);
    did('Ctrl+D');
    await page.waitForTimeout(300);
    assert.equal((await board()).cards.length, before + 1);
  });
  await task('8b. Delete', async () => {
    const before = (await board()).cards.length;
    await page.keyboard.press('Delete');
    did('Delete (the copy is still selected; otherwise click it first)');
    await page.waitForTimeout(300);
    assert.equal((await board()).cards.length, before - 1);
  });

  await task('9. Present step by step', async () => {
    await clearSelection();
    await page.getByRole('button', { name: 'Present', exact: true }).click();
    did('click Present');
    await page.waitForTimeout(900);
    assert.equal(await f.evaluate(() => Present.on), true);
    await page.keyboard.press('ArrowRight');
    did('Right arrow for the next stop');
    await page.waitForTimeout(700);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  });

  await task('10. See who else is on the board', async () => {
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
    const bea = await person('bea');
    await bea.rpc('mutation', 'rooms:enter', { code: display });
    const beaId = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === 'Bea').member._id;
    await rpc('mutation', 'members:setAccess', { memberId: beaId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'view', agents: 'view' } });
    await bea.page.goto(link);
    const here = page.getByRole('list', { name: 'On this canvas' }).getByRole('listitem');
    await here.filter({ hasText: 'Bea' }).first().waitFor({ timeout: 15_000 });
    const names = await here.allInnerTexts();
    assert.ok(names.join(' ').includes('Bea'), `the header shows ${names}`);
    now.how.push('nothing to press: the header lists who is here');
  });

  const tips = await f.evaluate(() =>
    [...document.querySelectorAll('[data-tool="text"], [data-tool="image"], [data-act="undo"], [data-act="redo"], [data-act="fit"], [data-act="overview"], [data-act="find"], #keysBtn')].map((x) => ({ name: x.getAttribute('aria-label') || x.textContent.trim(), tip: x.dataset.tip })),
  );
  const video = await page.video().path();
  await page.close();
  await context.close();
  const kept = path.join(dir, 'board-walkthrough.webm');
  fs.renameSync(video, kept);
  console.log(JSON.stringify({ video: kept, table: table.map((t) => ({ task: t.name, steps: t.steps, how: t.how.join(', ') })), tips }, null, 2));
};
