import assert from 'node:assert/strict';
import test from 'node:test';
import forms from '../databaseForms.mjs';
import devmode from '../devmode.mjs';

/** The requests a script's http steps send. They read no kept answer, so none is given. */
const requests = (steps) =>
  steps
    .filter(([kind]) => kind === 'http')
    .map(([, path, makeArgs]) => {
      const req = makeArgs({});
      assert.doesNotMatch(JSON.stringify(req), /undefined/, `${path}: a request must not send a lost value`);
      return { path, ...req };
    });

test('the form page is asked for links that are no form, and for paths and methods no route takes', () => {
  const sent = requests(forms);
  assert.ok(sent.every((r) => r.path === 'databaseFormHttp:page' && r.url.startsWith('/api/forms') && !r.signIn));
  assert.ok(sent.every((r) => r.compare.includes('content-type') && r.compare.includes('cache-control')));
  const pages = sent.filter((r) => r.compare.includes('content-security-policy'));
  assert.deepEqual(
    pages.map((r) => `${r.method} ${r.url}`),
    [`GET /api/forms/${'a'.repeat(64)}`, 'GET /api/forms/nope', 'GET /api/forms/nope/', 'GET /api/forms/nested/nope', 'POST /api/forms/nope'],
  );
  assert.equal(JSON.parse(pages.at(-1).body).title, 'Nobody');
  assert.deepEqual(
    sent.filter((r) => r.compare.includes('allow')).map((r) => `${r.method} ${r.url}`),
    ['GET /api/forms', 'GET /api/forms/', 'GET /api/forms//', 'PUT /api/forms/nope', 'HEAD /api/forms/nope'],
  );
});

test('the dev mode routes are asked without a connected browser, with every bearer the grammar refuses', () => {
  const sent = requests(devmode);
  assert.ok(sent.every((r) => /^(\/api\/devmode|\/\.well-known\/devmode-jwks\.json)/.test(r.url) && !r.signIn));
  assert.ok(sent.every((r) => r.compare.includes('content-type') && r.compare.includes('cache-control')));
  const calls = sent.filter((r) => r.method === 'POST' && r.url.startsWith('/api/devmode/call'));
  const auth = (a) => calls.filter((r) => r.headers.authorization === a).length;
  assert.equal(auth(undefined), 2);
  for (const refused of ['Basic krnl_dev_abc', 'Bearer krnl_dev_', 'Bearer krnl_dev_a b']) assert.equal(auth(refused), 1);
  // A token that is none: the body checks first, then every action.
  const none = calls.filter((r) => r.headers.authorization?.startsWith('Bearer krnl_dev_side-by-side'));
  assert.deepEqual(none.slice(0, 3).map((r) => r.body), ['{', 'null', JSON.stringify({ origin: 'https://devmode.example.com' })]);
  assert.deepEqual(
    none.slice(3).map((r) => JSON.parse(r.body).action),
    ['hello', 'pins', 'pass', 'file', 'upload', 'launch', 'disconnect'],
  );
  assert.deepEqual(
    sent.filter((r) => r.method === 'HEAD').map((r) => r.url),
    ['/api/devmode/frame', '/api/devmode/call', '/.well-known/devmode-jwks.json'],
  );
  // The key set is never fetched: the two sides are configured with different keys.
  assert.ok(!sent.some((r) => r.method === 'GET' && r.url.startsWith('/.well-known/')));
});
