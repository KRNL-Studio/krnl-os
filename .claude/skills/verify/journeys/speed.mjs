/* How smooth the app is where it runs: frames and keys while a person moves around it. It reports numbers and does not
   judge them, because a shared build machine and a desk with a graphics card are not the same thing.

     node .claude/skills/verify/atlas-verify.mjs up --built
     node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/speed.mjs --gpu

   SPEED_SLOW=4 slows the processor four times. SPEED_PRINT=moving makes the print move whatever the machine can do, else the app decides. */
const slow = Number(process.env.SPEED_SLOW ?? 1);
const print = process.env.SPEED_PRINT;

export default async ({ page, state, url, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  for (let i = 1; i <= 40; i++) await rpc('mutation', 'issues:create', { projectId, title: `Speed check ${i}`, status: i % 3 ? 'todo' : 'in_progress', priority: i % 4 });

  if (print) await page.addInitScript((chosen) => localStorage.setItem('atlas.print.device', JSON.stringify({ chosen })), print);
  const today = state.routes.inbox.replace(/inbox$/, 'today');
  const cdp = await page.context().newCDPSession(page);
  if (slow > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: slow });
  await page.goto(url(today));
  await settle();

  const rows = [];
  /** Runs `act` while the page notes every frame, every key and every long task. */
  const watch = async (name, act) => {
    await page.evaluate(() => {
      const seen = (window.__speed = { frames: [], keys: [], long: [], slow: [], on: true });
      let last = performance.now();
      const frame = (now) => {
        seen.frames.push(now - last);
        last = now;
        if (seen.on) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      seen.watchers = [
        ['event', (e) => e.interactionId && seen.keys.push(e.duration)],
        ['longtask', (e) => seen.long.push(e.duration)],
        // What a long frame was busy with, by the script that ran.
        ['long-animation-frame', (e) => e.duration > 100 && seen.slow.push([location.pathname.split('/').slice(3).join('/').slice(0, 24), Math.round(e.duration), Math.round(e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0), ...e.scripts.map((s) => `${s.invokerType} ${s.invoker.slice(-50)} ${s.sourceFunctionName}@${s.sourceURL.split('/').pop()}:${s.sourceCharPosition} ${Math.round(s.duration)} ms, ${Math.round(s.forcedStyleAndLayoutDuration)} of it layout`)])],
      ].map(([type, add]) => {
        const watcher = new PerformanceObserver((list) => list.getEntries().forEach(add));
        watcher.observe({ type, ...(type === 'event' && { durationThreshold: 16 }) });
        return watcher;
      });
    });
    await act();
    for (const frame of await page.evaluate(() => window.__speed.slow)) console.log(`SLOW ${name}: ${JSON.stringify(frame)}`);
    rows.push(
      await page.evaluate((step) => {
        const seen = window.__speed;
        seen.on = false;
        seen.watchers.forEach((w) => w.disconnect());
        const frames = seen.frames.slice(1).sort((a, b) => a - b);
        const at = (k) => Math.round((frames[Math.min(frames.length - 1, Math.floor(frames.length * k))] ?? 0) * 10) / 10;
        const total = frames.reduce((sum, ms) => sum + ms, 0);
        return {
          step,
          fps: Math.round((frames.length / total) * 1000),
          middle: at(0.5),
          p95: at(0.95),
          worst: at(1),
          over50: frames.filter((ms) => ms > 50).length,
          key: Math.max(0, ...seen.keys),
          longest: Math.round(Math.max(0, ...seen.long)),
        };
      }, name),
    );
  };
  const pause = (ms) => page.waitForTimeout(ms);
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  const places = async () => {
    for (const name of ['Inbox', 'Issues', 'Docs', 'Launch', 'Chat', 'Today']) {
      await rail.getByRole('link', { name, exact: true }).first().click();
      await pause(900);
    }
  };

  await shot('speed-today');
  await watch('Today at rest', () => pause(3000));
  await watch('pointer over Today', async () => {
    for (let i = 0; i < 60; i++) {
      await page.mouse.move(400 + 10 * i, 240 + 60 * Math.sin(i / 6));
      await pause(16);
    }
  });
  await watch('going round, first time', places);
  await watch('going round, second time', places);
  await watch('Find, three times', async () => {
    for (const word of ['launch', 'speed', 'rules']) {
      await page.keyboard.press('ControlOrMeta+k');
      await page.getByRole('dialog').waitFor();
      await page.keyboard.type(word, { delay: 70 });
      await pause(400);
      await page.keyboard.press('Escape');
      await pause(400);
    }
  });
  await page.goto(url(state.routes.issues));
  await settle();
  await watch('scrolling 41 issues', async () => {
    await page.mouse.move(300, 500);
    for (let i = 0; i < 40; i++) {
      await page.mouse.wheel(0, i < 20 ? 60 : -60);
      await pause(30);
    }
  });
  await page.goto(url(state.routes.chat));
  await settle();
  await watch('writing a message', async () => {
    await page.getByRole('textbox', { name: 'Message #launch' }).click();
    await page.keyboard.type('The checklist is ready for a second pair of eyes.', { delay: 50 });
    await pause(300);
  });

  const where = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2');
    const info = gl?.getExtension('WEBGL_debug_renderer_info');
    return {
      browser: navigator.userAgent.match(/(Edg|Chrome)\/[\d.]+/g)?.join(' '),
      cores: navigator.hardwareConcurrency,
      graphics: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'none',
      print: localStorage.getItem('atlas.print.device'),
      prints: [...document.querySelectorAll('[data-print]')].map((e) => e.dataset.print).join(' '),
    };
  });
  console.log(`SPEED ${JSON.stringify({ slow, ...where })}`);
  console.table(Object.fromEntries(rows.map(({ step, ...row }) => [step, row])));
};
