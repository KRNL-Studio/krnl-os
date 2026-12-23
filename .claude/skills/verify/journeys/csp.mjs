import assert from 'node:assert/strict';

/* The app under the Content-Security-Policy production sends (hub/shared/securityHeaders.ts, applied to this
   instance by hub/scripts/vite.ts). Visits every named route, the editor's menus, the board canvas, the
   sign-in pages and the agent join page, and fails on any policy violation or Permissions-Policy complaint.
   Run it again after changing the policy or adding a dependency that loads something from outside.
   The join page's 4xx for a made-up invite code shows up in consoleErrors on purpose. */
export default async ({ page, url, state, settle, shot }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  const problems = [];
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) =>
      console.error(`CSP violation: ${e.violatedDirective} blocked ${e.blockedURI || 'inline'} ${e.sourceFile || ''}:${e.lineNumber}`),
    );
  });
  page.on('console', (m) => {
    if (/content security policy|csp violation|refused to|permissions[- ]policy/i.test(m.text())) problems.push(`${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e}`));
  const refused = [];
  page.on('response', (r) => r.status() >= 400 && refused.push(`${r.status()} ${new URL(r.url()).pathname}`));
  const csp = async (route) => (await page.request.get(url(route))).headers()['content-security-policy'] ?? '';

  // The header itself: the app's policy on a page, and nothing inline allowed for scripts.
  const policy = await csp('/');
  // A built instance (`up --built`) sends production's policy as it is; the dev server adds one hash for React's refresh preamble.
  if (state.built) assert.match(policy, /(^|; )script-src 'self'(;|$)/, 'a built app allows no inline script at all');
  else assert.match(policy, /(^|; )script-src 'self' 'sha256-[A-Za-z0-9+/=]+'(;|$)/, 'the dev server allows only React\'s refresh preamble inline');
  assert.ok(!policy.includes('unsafe-eval'), 'eval is allowed');

  for (const [name, route] of Object.entries(state.routes)) {
    await page.goto(url(route));
    await settle();
    await shot(`csp-${name}`);
  }
  await page.goto(url('/connections'));
  await settle();

  // BlockNote's menus: slash commands, emoji, and the formatting toolbar on a selection.
  await page.goto(url(state.routes.doc));
  await settle();
  const editor = page.locator('.bn-editor [contenteditable="true"], .bn-editor').first();
  await editor.click();
  await page.keyboard.type('Policy check ');
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await page.waitForTimeout(500);
  await shot('csp-doc-slash-menu');
  await page.keyboard.press('Escape');
  await page.keyboard.type(':smile');
  await page.waitForTimeout(500);
  await shot('csp-doc-emoji-menu');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+a');
  await page.waitForTimeout(500);
  await shot('csp-doc-selection');

  // The board canvas is a page of its own in an iframe.
  await page.goto(url(state.routes.board));
  await settle();
  const canvas = page.frameLocator('iframe[src^="/canvas/"]');
  await canvas.locator('#stage').waitFor();
  // The phone's canvas has no tool strip; the stage loading is what the policy could break there.
  if (page.viewportSize().width >= 768) await canvas.getByRole('button', { name: 'Add a note' }).click();
  await page.waitForTimeout(500);
  await shot('csp-board-note');

  // The theme script runs before the page paints, from a file.
  await page.evaluate(() => localStorage.setItem('atlas.theme', 'dark'));
  await page.reload();
  await settle();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true, 'theme-init.js did not run');
  await shot('csp-dark');
  await page.evaluate(() => localStorage.removeItem('atlas.theme'));

  // Signed out: the landing page and our own sign-in page.
  for (const [name, route] of [['landing', '/?out='], ['signin', '/signin?out=']]) {
    await page.goto(url(route));
    await settle();
    await shot(`csp-${name}`);
  }

  // The agent join page, whose script moved to a file: a made-up code is refused by the API, in words.
  await page.goto(url('/agent/join.html#not-a-real-code'));
  await page.getByRole('button', { name: 'Get my key' }).click();
  await page.locator('#status.err').waitFor();
  assert.ok((await page.locator('#status').innerText()).length > 0, 'join.js did not report what the API said');
  await shot('csp-join');

  // The dev mode frame answers with its own policy, not the site-wide one.
  const frame = await page.request.get(url('/api/devmode/frame?site=nonsense'));
  assert.equal(frame.status(), 404);
  assert.equal(frame.headers()['content-security-policy'], "default-src 'none'; frame-ancestors 'none'");
  assert.equal(frame.headers()['x-content-type-options'], 'nosniff');

  assert.deepEqual(problems, [], `policy problems:\n${problems.join('\n')}`);
  // A blocked load is no response at all, so also check nothing else failed: only the join page's made-up code.
  assert.deepEqual(refused.filter((r) => !r.endsWith('/api/pair')), [], 'requests answered with an error');
};
