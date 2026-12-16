import assert from 'node:assert/strict';

// Run on a fresh built instance. Only the missing assets and the offline hover should report network errors.
export default async ({ page, url, state, shot }) => {
  assert.ok(state.built);
  const missing = (route) => route.fulfill({ status: 404, body: '' });
  const reload = page.getByRole('button', { name: 'Reload', exact: true });
  const failure = page.getByRole('alert').filter({ hasText: 'This page could not load' });
  const signIn = page.getByRole('link', { name: 'Sign in', exact: true }).first();
  const chat = page.getByRole('textbox', { name: 'Message #launch' });
  let heads = 0;
  let documents = 0;
  page.on('request', (r) => {
    if (r.method() === 'HEAD') heads++;
    if (r.resourceType() === 'document') documents++;
  });
  const check = (step, probes, loads) => {
    console.log(step, { heads, documents });
    assert.deepEqual([heads, documents], [probes, loads]);
    heads = documents = 0;
  };

  // Reaching for Sign in offline must leave the landing page alone on reconnect.
  await page.goto(url('/'));
  await signIn.waitFor();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    window.rejections = [];
    window.addEventListener('unhandledrejection', (e) => window.rejections.push(String(e.reason)));
  });
  const failed = page.waitForEvent('requestfailed', (r) => r.url().includes('/boot-'));
  await page.context().setOffline(true);
  try {
    await signIn.hover();
    await failed;
  } finally {
    await page.context().setOffline(false);
  }
  await page.evaluate(() => fetch('/api/health'));
  assert.deepEqual(await page.evaluate(() => window.rejections), []);
  check('Sign in hover', 0, 1);

  // Start a new document so no failed module from the offline hover can trigger this check.
  await page.goto(url('/'));
  let misses = 0;
  await page.route(/\/assets\/Terminal-[^/]+\.js$/, (route) => {
    misses++;
    return missing(route);
  });
  const demos = page.getByRole('link', { name: 'Agents', exact: true }).first();
  const loaded = page.waitForEvent('load');
  await demos.click();
  await loaded;
  await demos.click();
  await failure.waitFor();
  await reload.scrollIntoViewIfNeeded();
  assert.ok(await signIn.isVisible());
  assert.equal(misses, 2);
  check('Landing demo', 1, 2);
  await shot('landing-demo');
  await page.evaluate(() => sessionStorage.removeItem('atlas.chunkReload'));

  // A second failure at boot must have a way out, even before the app has loaded.
  await page.route(/\/assets\/boot-[^/]+\.js$/, missing, { times: 2 });
  await page.goto(url(state.routes.chat));
  await failure.waitFor();
  check('Boot', 1, 2);
  await shot('boot-reload');
  await reload.click();
  await chat.waitFor();
  check('Manual reload', 0, 1);
  await page.evaluate(() => sessionStorage.removeItem('atlas.chunkReload'));

  // A transient CSS failure should need a fresh request on opening, without a page reload.
  await page.route(/\/assets\/AgentsPage-[^/]+\.css$/, missing, { times: 1 });
  const agents = page.getByRole('link', { name: 'Agents', exact: true });
  await page.evaluate(() => {
    window.cssFailure = new Promise((resolve) => {
      window.addEventListener('vite:preloadError', (e) => resolve(e.payload.message), { once: true });
    });
  });
  await agents.hover();
  assert.match(await page.evaluate(() => window.cssFailure), /Unable to preload CSS/);
  check('Agents hover', 0, 0);
  const retry = page.waitForResponse((r) => r.url().includes('/AgentsPage-') && r.url().endsWith('.css') && r.ok());
  await agents.click();
  await retry;
  const empty = page.getByText('No devices connected', { exact: true });
  await empty.or(page.locator('.agents-page section')).first().waitFor();
  const rules = await page.evaluate(() => [...document.styleSheets].find((s) => s.href?.includes('AgentsPage-'))?.cssRules.length);
  console.log('Agents stylesheet rules', rules);
  assert.ok(rules > 0);
  check('Agents opened', 0, 0);
  await shot('agents-styled');

  // A returning browser warms Shell while signing in, even on a public page that never opens it.
  await page.evaluate(() => sessionStorage.removeItem('atlas.chunkReload'));
  await page.route(/\/assets\/Shell-[^/]+\.js$/, missing);
  const shell = page.waitForResponse((r) => r.url().includes('/Shell-') && r.status() === 404);
  await page.goto(url('/signin?out'));
  await shell;
  await page.waitForLoadState('networkidle');
  check('Shell prefetch', 0, 1);
  await shot('shell-prefetch');
};
