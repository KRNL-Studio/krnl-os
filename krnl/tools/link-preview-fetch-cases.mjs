#!/usr/bin/env node
/* Responses for the port of hub/convex/linkPreview.ts's fetch (krnl-api functions/link_preview/fetch.rs),
   each with what today's code makes of it. The Rust tests serve each response the same way and check
   the port reads the same page, or refuses it as today's does.

     node tools/link-preview-fetch-cases.mjs > crates/krnl-api/src/functions/link_preview/fetch_cases.json

   The part of the action that fetches and reads the page (from `const selected` to the page's
   reading) is taken from the file as it is, with Node's own TypeScript stripping, and run with the
   undici hub/ installs, against a local server that answers with each response as it is written
   here, in one piece. A page is recorded by its length, its first characters and its SHA-256, so a
   large one does not make the file large. */

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(HERE, '../../hub/convex/linkPreview.ts'), 'utf8');
const undici = createRequire(path.join(HERE, '../../hub/package.json')).resolve('undici');

const limit = source.slice(source.indexOf('const MAX_HTML'), source.indexOf('\n', source.indexOf('const MAX_HTML')));
const fetching = source.slice(source.indexOf('    const selected = addresses[0];'), source.indexOf('    const titleTag'));
const module = `import { Agent, fetch } from ${JSON.stringify(pathToFileURL(undici).href)};
${limit}
export async function fetchPage(url: URL, addresses: { address: string; family: number }[]) {
${fetching}
  return html;
}
`;
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'link-preview-fetch-')), 'today.mjs');
fs.writeFileSync(file, stripTypeScriptTypes(module));
const today = await import(pathToFileURL(file).href);
fs.rmSync(path.dirname(file), { recursive: true });

/* ------------------------------------------------------------------ responses */

const PAGE = '<html><head><title>Launch plan</title><meta property="og:title" content="Plan"></head><body>' + 'Ready. '.repeat(40) + '</body></html>';
const BIG = '<title>Big</title>' + '<p>row</p>'.repeat(100_000);
const gzip = (b) => zlib.gzipSync(b);
const deflate = (b) => zlib.deflateSync(b);
const raw = (b) => zlib.deflateRawSync(b);
const br = (b) => zlib.brotliCompressSync(b);
const cut = (b, n) => b.subarray(0, n);
const bytes = (s) => Buffer.from(s, 'latin1');

function response({ status = '200 OK', headers = [['content-type', 'text/html']], body = Buffer.from(PAGE), length = true }) {
  const lines = [`HTTP/1.1 ${status}`, ...headers.map(([k, v]) => `${k}: ${v}`)];
  if (length) lines.push(`content-length: ${body.length}`);
  return Buffer.concat([bytes(lines.join('\r\n') + '\r\n\r\n'), body]);
}
const coded = (coding, body, more = []) => response({ headers: [['content-type', 'text/html'], ['content-encoding', coding], ...more], body });

const gz = gzip(PAGE);
const cases = {
  // Which responses are pages.
  'a page': response({}),
  'with a charset': response({ headers: [['content-type', 'text/html; charset=utf-8']] }),
  'two content types, one HTML': response({ headers: [['content-type', 'text/plain'], ['content-type', 'text/html']] }),
  'HTML in capitals': response({ headers: [['content-type', 'TEXT/HTML']] }),
  'XHTML': response({ headers: [['content-type', 'application/xhtml+xml']] }),
  'plain text': response({ headers: [['content-type', 'text/plain']] }),
  'no content type': response({ headers: [] }),
  'not found': response({ status: '404 Not Found' }),
  'a server error': response({ status: '500 Internal Server Error' }),
  'a redirect': response({ status: '301 Moved Permanently', headers: [['content-type', 'text/html'], ['location', 'https://example.com/']] }),
  'not modified': response({ status: '304 Not Modified', length: false, body: Buffer.alloc(0) }),
  'no content': response({ status: '204 No Content', length: false, body: Buffer.alloc(0) }),
  'reset content': response({ status: '205 Reset Content', body: Buffer.alloc(0) }),
  'partial content': response({ status: '206 Partial Content' }),
  'non-authoritative': response({ status: '203 Non-Authoritative Information' }),
  'a 299': response({ status: '299 Whatever' }),
  'an empty page': response({ body: Buffer.alloc(0) }),

  // How the body arrives.
  'chunked': response({ headers: [['content-type', 'text/html'], ['transfer-encoding', 'chunked']], length: false, body: bytes('5\r\n<titl\r\n9\r\ne>Chunked\r\n8\r\n</title>\r\n0\r\n\r\n') }),
  'read to the close': response({ headers: [['content-type', 'text/html'], ['connection', 'close']], length: false }),
  'shorter than it says': Buffer.concat([bytes('HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 9999\r\n\r\n'), Buffer.from(PAGE)]),

  // Content codings.
  'gzip': coded('gzip', gz),
  'x-gzip': coded('x-gzip', gz),
  'GZIP in capitals': coded('GZIP', gz),
  'gzip with spaces': coded('  gzip ', gz),
  'gzip with a no-break space': coded('gzip\xa0', gz),
  'deflate in zlib form': coded('deflate', deflate(PAGE)),
  'deflate raw': coded('deflate', raw(PAGE)),
  'brotli': coded('br', br(PAGE)),
  'gzip then brotli': coded('gzip, br', br(gz)),
  'two headers, gzip then brotli': coded('gzip', br(gz), [['content-encoding', 'br']]),
  'five codings': coded('gzip,gzip,gzip,gzip,gzip', gzip(gzip(gzip(gzip(gz))))),
  'six codings': coded('gzip,gzip,gzip,gzip,gzip,gzip', gzip(gzip(gzip(gzip(gzip(gz)))))),
  'identity': coded('identity', Buffer.from(PAGE)),
  'gzip and an unknown one': coded('gzip, identity', gz),
  'an unknown one and gzip': coded('identity, gzip', gz),
  'gzip and an empty one': coded('gzip,', gz),
  'an empty coding': coded('', gz),
  'zstd': coded('zstd', zlib.zstdCompressSync(PAGE)),
  'gzip cut short': coded('gzip', cut(gz, Math.floor(gz.length / 2))),
  'gzip cut in its header': coded('gzip', cut(gz, 5)),
  'gzip without its trailer': coded('gzip', cut(gz, gz.length - 8)),
  'two gzip members': coded('gzip', Buffer.concat([gzip('<title>One'), gzip(' and two</title>')])),
  'gzip padded with zeros': coded('gzip', Buffer.concat([gz, Buffer.alloc(16)])),
  'gzip and then junk': coded('gzip', Buffer.concat([gz, bytes('junk')])),
  'gzip and then a zero and junk': coded('gzip', Buffer.concat([gz, bytes('\0junk')])),
  'gzip with a wrong check': coded('gzip', Buffer.concat([cut(gz, gz.length - 8), Buffer.from([1, 2, 3, 4]), gz.subarray(gz.length - 4)])),
  'gzip that is not gzip': coded('gzip', Buffer.from(PAGE)),
  'deflate cut short': coded('deflate', cut(deflate(PAGE), 40)),
  'deflate and then junk': coded('deflate', Buffer.concat([deflate(PAGE), bytes('junk')])),
  'brotli cut short': coded('br', cut(br(PAGE), 20)),
  'brotli and then junk': coded('br', Buffer.concat([br(PAGE), bytes('junk')])),
  'brotli that is not brotli': coded('br', Buffer.from(PAGE)),
  'a large page in gzip': coded('gzip', gzip(BIG)),
  'a large page in brotli': coded('br', br(BIG)),
  'a large page in deflate': coded('deflate', deflate(BIG)),

  // Reading it as text.
  'a byte order mark': response({ body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(PAGE)]) }),
  'two byte order marks': response({ body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]), Buffer.from(PAGE)]) }),
  'bad UTF-8': response({ body: Buffer.from([0x3c, 0x80, 0xc0, 0xaf, 0xe0, 0x80, 0xaf, 0xed, 0xa0, 0x80, 0xf0, 0x9f, 0x98, 0xf5, 0xff, 0xc3, 0x28, 0xe2, 0x82, 0x41, 0xf4, 0x90, 0x80, 0x80, 0x3e]) }),
  'UTF-8 cut in a character': response({ body: Buffer.from('<title>😀', 'utf8').subarray(0, 9) }),
  'UTF-16': response({ body: Buffer.from('﻿<title>Wide</title>', 'utf16le') }),
};

/* ------------------------------------------------------------------ what today's code makes of them */

function serve(answer) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let got = '';
      socket.on('data', (d) => {
        got += d.toString('latin1');
        if (got.includes('\r\n\r\n')) socket.end(answer);
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const page = (html) => ({
  length: html.length,
  head: [...html].slice(0, 80).join(''),
  sha256: crypto.createHash('sha256').update(html, 'utf8').digest('hex'),
});

const out = [];
for (const [name, answer] of Object.entries(cases)) {
  const server = await serve(answer);
  const url = new URL(`http://preview.example:${server.address().port}/`);
  let outcome;
  try {
    outcome = { page: page(await today.fetchPage(url, [{ address: '127.0.0.1', family: 4 }])) };
  } catch (e) {
    outcome = { error: e.message };
  }
  await new Promise((r) => server.close(r));
  out.push({ name, response: answer.toString('base64'), ...outcome });
}
process.stdout.write(JSON.stringify({ cases: out }, null, 1) + '\n');
