import assert from 'node:assert/strict';

// Stop at the first import to discover just its dependencies, before the app starts loading pages.
export default async ({ page, url, state, shot }) => {
  assert.ok(state.built);
  const phone = page.viewportSize().width === 390;
  if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    localStorage.removeItem('atlas.session');
    sessionStorage.setItem('atlas.chunkReload', String(Date.now()));
  });
  for (const [name, path, module] of [['landing', '/', 'startLanding'], ['signin', '/signin?out', 'boot'], ['chat', state.routes.chat, 'boot']]) {
    const first = new RegExp('/assets/' + module + '-[^/]+\\.js$');
    const missing = (route) => route.fulfill({ status: 404, body: '' });
    await page.route(first, missing);
    await page.goto(url(path));
    await page.waitForLoadState('networkidle');
    const files = await page.evaluate(() =>
      [...document.querySelectorAll('link[rel=modulepreload], link[rel=stylesheet]')].map((link) => link.href),
    );
    await page.unroute(first);
    assert.ok(files.some((file) => file.endsWith('.js')), name);
    for (const file of new Set(files)) {
      let misses = 0;
      await page.route(file, (route) => {
        misses++;
        return missing(route);
      });
      await page.goto(url(path));
      await page.waitForLoadState('networkidle');
      const text = (await page.locator('body').innerText()).trim();
      console.log(name, file.split('/').at(-1), { misses, text: text.slice(0, 45) });
      assert.ok(misses && text, file);
      if (!file.endsWith('.css') || !file.includes('/assets/index-')) {
        assert.ok(await page.getByRole('button', { name: 'Reload', exact: true }).isVisible(), file);
      }
      if (first.test(file)) await shot(name + '-startup');
      await page.unroute(file);
    }
    console.log(name, 'startup dependencies checked', new Set(files).size);
  }
};
