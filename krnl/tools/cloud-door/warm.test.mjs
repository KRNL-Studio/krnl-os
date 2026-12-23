import assert from 'node:assert/strict';
import { test } from 'node:test';
import { warm } from './warm.mjs';

const files = {
  '/w/warm': '<link href="/assets/app-1.css"><script src="/assets/app-1.js"></script>',
  '/assets/app-1.js': 'import"./react-2.js";const page=()=>import("./Docs-3.js");m(["assets/Docs-3.css"])',
  '/assets/react-2.js': 'import"./app-1.js"',
  '/assets/Docs-3.js': '',
  '/assets/app-1.css': '@font-face{src:url(/assets/words-4.woff2)}',
  '/assets/Docs-3.css': '@font-face{src:url("./gone-5.woff2")}',
  '/assets/words-4.woff2': 'url(./not-a-name.js)',
};

test('every file is asked for once, whichever file names it', async () => {
  const asked = [];
  globalThis.fetch = async (url) => {
    const { pathname } = new URL(url);
    asked.push(pathname);
    const body = files[pathname];
    return new Response(body ?? '', { status: body === undefined ? 404 : 200, headers: { 'cf-cache-status': 'MISS' } });
  };
  assert.deepEqual(await warm('https://a.example'), { files: 7, answers: { '200 MISS': 6, '404 MISS': 1 } });
  assert.deepEqual(asked.toSorted(), [...Object.keys(files), '/assets/gone-5.woff2'].toSorted());
});

test('an address that is not a workspace is an error', async () => {
  globalThis.fetch = async () => new Response('', { status: 404 });
  await assert.rejects(warm('https://a.example'), /answered 404 and named no files/);
});
