import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/* A channel stays where the reader put it. Scrolling up through a few hundred messages of every length, the line being read moves
   only as far as the scroll does, while older pages load and rows are drawn for the first time. Someone else's new messages, and
   edits below, do not move it either: a button says how many came, and goes to them. Only the rows near the screen are drawn.
   Run it with and without --phone. */

const MANY = 260;
const body = (i) =>
  [
    `Message ${i}`,
    `Message ${i}. ${'The hall is booked from four, and the caterer wants the numbers by Thursday. '.repeat(1 + (i % 4))}`,
    `Message ${i}\n\n- Doors at 18:00\n- First talk at 19:00\n- Last orders at 21:30`,
    `Message ${i}: \`npm run build\` and then\n\n\`\`\`\n${'line of output\n'.repeat(2 + (i % 5))}\`\`\``,
    `Message ${i}?`,
  ][i % 5];

/** Batches of writes, as the browser sends them. */
async function post(url, channelId, from, to) {
  for (let i = from; i < to; i += 20) {
    const calls = Array.from({ length: Math.min(20, to - i) }, (_, n) => ({ kind: 'mutation', path: 'messages:send', args: { channelId, body: body(i + n) } }));
    const res = await fetch(url('/api/rpc'), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer dev' }, body: JSON.stringify({ calls }) });
    const { results } = await res.json();
    const bad = results?.find((r) => r.status !== 'success');
    assert.ok(results && !bad, `could not post: ${JSON.stringify(bad ?? res.status)}`);
  }
}

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const { workspaceId, projectId } = state.ids;
  const name = `long-${page.viewportSize().width}-${randomUUID().slice(0, 8)}`;
  const channelId = await rpc('mutation', 'channels:create', { workspaceId, projectId, name });
  // Messages in one batch may land in any order, so the oldest and the newest go on their own.
  await post(url, channelId, 0, 1);
  await post(url, channelId, 1, MANY - 1);
  await post(url, channelId, MANY - 1, MANY);
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/chat/${channelId}`));
  await settle();
  const feed = page.getByRole('log');
  const row = (n) => page.locator('[data-message]').filter({ hasText: new RegExp(`Message ${n}\\b`) });
  await row(MANY - 1).waitFor();

  /** Scrolls by `by` of what the screen holds, and says how far the line at the middle of the screen strayed from where that should
   *  have put it, in any of the frames after. */
  const step = (by) =>
    feed.evaluate(async (box, by) => {
      const frame = () => new Promise((done) => requestAnimationFrame(done));
      const middle = () => {
        const { left, top, width, height } = box.getBoundingClientRect();
        return document.elementsFromPoint(left + width / 2, top + height / 2).find((el) => el.closest('[data-row]'))?.closest('[data-row]');
      };
      // The start of the channel holds no row at its middle: the nearest row will do.
      const read = middle() ?? box.querySelector('[data-row]');
      const key = read.dataset.row;
      const before = read.getBoundingClientRect().top;
      const at = box.scrollTop;
      box.scrollTop = at + Math.round(by * box.clientHeight);
      const went = box.scrollTop - at;
      let strayed = 0;
      for (let i = 0; i < 8; i++) {
        await frame();
        const now = box.querySelector(`[data-row="${CSS.escape(key)}"]`);
        if (now) strayed = Math.max(strayed, Math.abs(now.getBoundingClientRect().top - before + went));
      }
      return { went, strayed, rows: box.querySelectorAll('[data-row]').length, key };
    }, by);

  let most = 0;
  let steps = 0;
  for (let still = 0; still < 4 && steps < 400; steps++) {
    // Most of a screen at a time, so each step gets past the rows that are drawn, over ones that have never been measured.
    const { went, strayed, rows } = await step(-0.8);
    assert.ok(strayed <= 1, `step ${steps} moved the line being read by ${strayed.toFixed(1)} px`);
    most = Math.max(most, rows);
    if (went) still = 0;
    else {
      // At the oldest row there is: more may be on their way.
      still++;
      await page.waitForTimeout(150);
    }
  }
  await row(0).waitFor();
  assert.ok(await page.locator('.feed-start').isVisible(), 'the channel ends at its name');
  assert.ok(most < 70, `${most} rows were drawn at once`);
  await shot('chat-feed-start');

  // Half way back down, someone else writes, and someone edits what is below.
  for (let i = 0; i < 12; i++) await step(0.7);
  const where = () =>
    feed.evaluate((box) => {
      const top = box.getBoundingClientRect().top;
      const read = [...box.querySelectorAll('[data-row]')].find((r) => r.getBoundingClientRect().bottom > top + 60);
      return { key: read.dataset.row, at: read.getBoundingClientRect().top - top, drawn: box.querySelectorAll('[data-row]').length };
    });
  const before = await where();
  await post(url, channelId, MANY, MANY + 3);
  const newest = page.getByRole('button', { name: '3 new messages' });
  await newest.waitFor();
  const { page: newer } = await rpc('query', 'messages:list', { channelId, paginationOpts: { numItems: 3, cursor: null } });
  const last = newer.find((r) => r.message.body.startsWith(`Message ${MANY + 2}`)).message;
  await rpc('mutation', 'messages:edit', { id: last._id, body: `Message ${MANY + 2}, now with a great deal more to say. ${'And more. '.repeat(120)}` });
  await page.waitForTimeout(600);
  const after = await where();
  assert.equal(after.key, before.key);
  assert.ok(Math.abs(after.at - before.at) <= 1, `new messages moved what was being read by ${after.at - before.at} px`);
  await shot('chat-feed-new-below');

  // The button goes to them, and what is sent from here follows.
  await newest.click();
  await row(MANY + 2).waitFor();
  assert.equal(await newest.count(), 0);
  const box = page.locator('.talk [data-composer] textarea');
  await box.fill('Read them all');
  await box.press('Enter');
  await page.locator('[data-message]').filter({ hasText: 'Read them all' }).waitFor();
  await page.waitForTimeout(300);
  assert.ok(await feed.evaluate((el) => Math.abs(el.scrollTop) <= 1), 'a message sent leaves the feed at its end');
  await shot('chat-feed-end');
  return { steps, most };
};
