import assert from 'node:assert/strict';

// A successful HTTP response can still leave the browser with a broken module.
export default async ({ page, state, url, shot }) => {
  assert.ok(state.built);
  if (page.viewportSize().width !== 390) await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    localStorage.removeItem('atlas.session');
    sessionStorage.setItem('atlas.chunkReload', String(Date.now()));
  });
  const reload = page.getByRole('button', { name: 'Reload', exact: true });
  const script = (body) => ({ contentType: 'application/javascript', body });
  const issues = state.routes.inbox.replace(/inbox$/, 'my-issues');
  const failures = [];
  for (const [name, path, file, body] of [
    ['landing', '/', 'startLanding', ''],
    ['empty', issues, 'MyIssues', ''],
    ['initialisation', issues, 'MyIssues', 'throw new ReferenceError("Page failed to start")'],
  ]) {
    // Keep interception in place while the other startup requests are in flight.
    const asset = '**/' + file + '-*.js';
    await page.route(asset, (route) => route.fulfill(script(body)));
    await page.goto(url(path));
    if (path === issues) await page.getByRole('alert').filter({ hasText: 'This page could not load' }).waitFor();
    await page.waitForLoadState('networkidle');
    await page.unroute(asset);
    await shot(name);
    if (!(await reload.isVisible())) {
      failures.push(name);
      continue;
    }
    await reload.click();
    if (path === '/') await page.getByRole('link', { name: 'Sign in', exact: true }).first().waitFor();
    else await page.getByText('Nothing assigned to you', { exact: true }).waitFor();
    await page.waitForLoadState('networkidle');
    console.log(name, 'recovered with Reload');
  }

  // A render error can be retried without loading the file again.
  await page.route('**/MyIssues-*.js', (route) => route.fulfill(script(
    'export function MyIssues() { if (!window.repaired) throw new ReferenceError("Render failed"); return "Working again" }',
  )));
  await page.goto(url(issues));
  const retry = page.getByRole('alert').getByRole('button', { name: 'Try again' });
  await retry.waitFor();
  await page.evaluate(() => { window.repaired = true; });
  await retry.click();
  await page.getByText('Working again').waitFor();
  await page.waitForLoadState('networkidle');
  await page.unroute('**/MyIssues-*.js');
  console.log('Render recovered with Try again');

  const reports = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/client-error')) reports.push(r.postDataJSON().message);
  });
  const editor = page.getByRole('textbox', { name: 'Message #launch' });
  for (const [name, body, expected] of [
    ['empty', '', /KnowledgeWebMcp/],
    ['syntax', 'export const broken = (', /SyntaxError/],
    ['init', 'throw new Error("Tools failed to start")', /Tools failed to start/],
  ]) {
    reports.length = 0;
    const gate = Promise.withResolvers();
    await page.route('**/KnowledgeWebMcp-*.js', async (route) => {
      await gate.promise;
      await route.fulfill(script(body));
    });
    await page.goto(url(state.routes.chat), { waitUntil: 'domcontentloaded' });
    try {
      await editor.fill('Keep this draft');
    } finally {
      gate.resolve();
    }
    await page.waitForLoadState('networkidle');
    await page.unroute('**/KnowledgeWebMcp-*.js');
    await shot('tools-' + name);
    const retained = await editor.evaluateAll(([e]) => e === document.activeElement && e.value === 'Keep this draft');
    console.log(name, { retained, reports });
    if (!retained || reports.length !== 1 || !expected.test(reports[0])) failures.push('tools-' + name);
  }
  assert.deepEqual(failures, []);
};
