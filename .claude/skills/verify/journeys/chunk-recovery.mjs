import assert from 'node:assert/strict';

// Run on a fresh built instance. Only the missing assets should report network errors.
export default async ({ page, url, state, shot }) => {
  assert.ok(state.built);
  const missing = (route) => route.fulfill({ status: 404, body: '' });
  const reload = page.getByRole('button', { name: 'Reload', exact: true });
  const failure = page.getByRole('alert').filter({ hasText: 'This page could not load' });
  const signIn = page.getByRole('link', { name: 'Sign in', exact: true }).first();
  const phone = page.viewportSize().width < 768;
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

  // Reaching for Sign in offline must leave the home page alone on reconnect.
  await page.goto(url('/home.html'));
  await signIn.waitFor();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => {
    window.rejections = [];
    window.addEventListener('unhandledrejection', (e) => window.rejections.push(String(e.reason)));
  });
  // Home is a separate document. Its plain link loads the app only on activation.
  assert.equal(await signIn.getAttribute('href'), '/signin');
  const boot = /\/assets\/boot-[^/]+\.js$/;
  const loads = [];
  page.on('request', (r) => { if (boot.test(r.url())) loads.push(r.url()); });
  await page.context().setOffline(true);
  try {
    await signIn.hover();
    await signIn.focus();
    assert.equal(await signIn.evaluate((a) => a.matches(':hover:focus')), true);
  } finally {
    await page.context().setOffline(false);
  }
  await page.evaluate(() => fetch('/api/health'));
  assert.deepEqual(await page.evaluate(() => window.rejections), []);
  assert.deepEqual(loads, []);
  check('Sign in hover', 0, 1);
  await Promise.all([page.waitForResponse((r) => boot.test(r.url()) && r.ok()), signIn.click()]);
  await page.waitForLoadState('networkidle');
  check('Sign in opened', 0, 1);

  // A second failure at boot must have a way out, even before the app has loaded.
  await page.route(boot, missing);
  await page.goto(url(state.routes.chat));
  await failure.waitFor();
  await page.waitForLoadState('networkidle');
  check('Boot', 1, 2);
  await shot('boot-reload');
  await page.unroute(boot);
  // Catch the phone's idle prefetch too. Its Projects list has no hover action.
  let asked = 0;
  await page.route(/\/assets\/AgentsPage-[^/]+\.css$/, (route) => ++asked === 1 ? missing(route) : route.continue());
  await page.addInitScript((phone) => {
    if (!phone) Object.defineProperty(navigator, 'connection', { value: { saveData: true } });
    window.addEventListener('vite:preloadError', (e) => { window.cssFailure = e.payload.message; }, { once: true });
  }, phone);
  await reload.click();
  await chat.waitFor();
  check('Manual reload', 0, 1);
  await page.evaluate(() => sessionStorage.removeItem('atlas.chunkReload'));

  // A transient CSS failure should need a fresh request on opening, without a page reload.
  const agents = page.getByRole('link', { name: 'Your AIs', exact: true }).first();
  if (phone) await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Projects' }).click();
  else await agents.hover();
  await page.waitForFunction(() => window.cssFailure);
  assert.match(await page.evaluate(() => window.cssFailure), /Unable to preload CSS/);
  check('Agents hover', 0, 0);
  const retry = page.waitForResponse((r) => r.url().includes('/AgentsPage-') && r.url().endsWith('.css') && r.ok());
  await agents.click();
  await retry;
  await page.getByRole('heading', { level: 1, name: 'Your AIs' }).waitFor();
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
