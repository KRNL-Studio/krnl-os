#!/usr/bin/env node
/* Cases for the port of hub/convex/linkPreview.ts (krnl-api functions/link_preview.rs): links, the
   addresses a lookup may give, and pages, each with what today's code makes of it. The Rust tests
   check every case.

     node tools/link-preview-cases.mjs [count] > crates/krnl-api/src/functions/link_preview/cases.json

   linkPreview.ts exports only its action, so its helpers (pageUrl, publicAddress, decode, meta) and
   the part of the action that reads a fetched page are taken from the file as they are, with Node's
   own TypeScript stripping (Node 22.13 or later). The same seed gives the same cases, so the file
   only changes when today's code does.

   A JavaScript string can hold half of a surrogate pair (`&#xD800;`, or a title cut in the middle of
   an emoji); a Rust one cannot, and a page shows one as U+FFFD. So every answer here is made
   well-formed (`toWellFormed`), which is what the port writes. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(HERE, '../../hub/convex/linkPreview.ts'), 'utf8');

// The helpers, and the action's reading of the page, from today's file.
const helpers = source.slice(source.indexOf('const MAX_HTML'), source.indexOf('export const fetchPreview'));
const reading = source.slice(source.indexOf('    const titleTag'), source.indexOf('    return { title, description'));
const module = `import { isIP } from 'node:net';
${helpers}
export { pageUrl, publicAddress, decode, meta };
export function read(html: string, href: string) {
  const url = new URL(href);
${reading}
  return { title, description, host: url.hostname, url: url.href, image };
}
`;
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'link-preview-')), 'today.mjs');
fs.writeFileSync(file, stripTypeScriptTypes(module));
const today = await import(pathToFileURL(file).href);
fs.rmSync(path.dirname(file), { recursive: true });

const count = Number(process.argv[2] ?? 300);
let seed = 0x6c696e6b;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (pieces, most) => Array.from({ length: 1 + Math.floor(random() * most) }, () => pick(pieces)).join('');
const well = (v) => (typeof v === 'string' ? v.toWellFormed() : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, well(x)])));
const outcome = (f) => {
  try {
    return { ok: well(f()) };
  } catch (e) {
    return { error: e instanceof TypeError ? 'Invalid URL' : e.message };
  }
};

/* ------------------------------------------------------------------ links */

const LINKS = [
  'https://example.com', 'http://example.com/a?b=c#d', 'https://EXAMPLE.com.', 'https://example.com:443/x',
  'http://example.com:80', 'https://example.com:80', 'http://example.com:443', 'https://example.com:8443',
  'ftp://example.com', 'javascript:alert(1)', 'https://user@example.com', 'https://:pw@example.com',
  'https://localhost', 'https://a.localhost', 'https://printer.local', 'https://x.internal', 'https://x.test',
  'https://x.invalid', 'https://x.test.', 'https://intranet', 'https://127.0.0.1', 'https://10.0.0.1',
  'https://[::1]', 'https://[2606:4700::1]', 'https://0x7f.1', 'https://2130706433', 'https://bücher.de',
  'https://xn--bcher-kva.de', 'https://ex ample.com', ' https://example.com ', 'https://example.com\t/a\n',
  'example.com', '//example.com', 'https:example.com', 'https://example.com/' + 'a'.repeat(2000),
  'https://example.com/' + 'a'.repeat(1970), 'https://example.com/😀', 'HTTPS://Example.COM/Path',
  'https://example.com/a/../b/./c', 'https://example.com?q=a b', 'https://exa%41mple.com', 'https://-x-.com',
  'http://1.2.3.4.', 'https://sub.domain.example.co.uk/', 'https://example.com:0', 'https://example.com:65536',
  'https://example.com:/x', 'https://example..com', 'https://.example.com', 'https://example.com\\a\\b',
];
const HOSTS = ['example.com', 'EXAMPLE.org', 'a.b.c', 'local', 'x.local', 'bücher.de', '127.0.0.1', '[::1]', 'intranet', 'x.test', '1.2.3.4', 'a..b'];
const links = [...LINKS];
for (let i = 0; i < count; i++) {
  const scheme = pick(['https://', 'http://', 'HTTP://', 'ftp://', 'https:', '']);
  const user = pick(['', '', '', 'u@', 'u:p@', ':p@']);
  const port = pick(['', '', '', ':80', ':443', ':8080', ':']);
  const rest = some(['', '/', '/a', '?q=1', '#f', '/%20', ' ', '\t', '😀', '/..', '\\'], 3);
  links.push(scheme + user + pick(HOSTS) + pick(['', '', '.']) + port + rest);
}

/* ------------------------------------------------------------------ addresses */

const ADDRESSES = [
  '8.8.8.8', '1.1.1.1', '0.0.0.0', '10.1.2.3', '127.0.0.1', '100.63.0.1', '100.64.0.1', '100.127.255.255',
  '100.128.0.1', '169.254.1.1', '169.253.1.1', '172.15.0.1', '172.16.0.1', '172.31.0.1', '172.32.0.1',
  '192.168.0.1', '192.0.0.1', '192.0.1.1', '192.0.2.1', '192.0.3.1', '198.18.0.1', '198.19.0.1', '198.20.0.1',
  '198.51.100.1', '198.51.101.1', '203.0.113.1', '203.0.114.1', '223.255.255.255', '224.0.0.1', '255.255.255.255',
  '01.2.3.4', '1.2.3', '1.2.3.256', ' 1.2.3.4', '::1', '::', '2606:4700::6810:84e5', '2001:db8::1', '2001:db9::1',
  '3fff::1', '4000::1', '1fff::1', 'fe80::1', 'fc00::1', 'ff02::1', '::ffff:8.8.8.8', '::ffff:127.0.0.1',
  '::FFFF:8.8.8.8', '::ffff:808:808', '2606:4700::1%eth0', '2a00:1450:4001:82a::200e', '200:1::1', '2001::1',
  '2606:4700:0:0:0:0:6810:84e5', 'gggg::1', '2606:4700::6810:84e5:1:2:3:4', '', 'example.com',
];
const addresses = [...ADDRESSES];
for (let i = 0; i < count; i++) {
  if (random() < 0.5) addresses.push(Array.from({ length: 4 }, () => pick(['0', '1', '10', '100', '127', '169', '172', '192', '198', '203', '224', '254', '255', '256', '01', String(Math.floor(random() * 256))])).join('.'));
  else addresses.push(pick(['', '::ffff:', '2', '3', 'fe80', '2001:db8', '2a00', '3fff', '20']) + some([':', '::', '0', '1', 'a', 'f', 'db8', '1:2', '%1'], 5));
}

/* ------------------------------------------------------------------ entities and pages */

const ENTITY = ['&amp;', '&AMP;', '&quot;', '&apos;', '&lt;', '&gt;', '&nbsp;', '&nbſp;', '&copy;', '&#65;', '&#x41;', '&#X41;', '&#x1F600;', '&#128512;', '&#0;', '&#x110000;', '&#xD83D;', '&#xDE00;', '&#xD83D;&#xDE00;', '&#65', '&#x', '&#;', '&amp;#65;', '&#00000000065;', '&#x' + '0'.repeat(30) + '41;', '&#99999999999999999999;', 'a', ' ', 'é', '😀', '&', '#', ';', 'x'];
const decodes = [];
for (let i = 0; i < count; i++) decodes.push(some(ENTITY, 6));

const TEXT = ['Launch', ' plan', '  ', '\n', '\t', ' ', '﻿', '\u0085', ' ', 'é', '😀', '&amp;', '&#x1F600;', '&#xD83D;', '<b>bold</b>', '<', '>', '"', "'", 'İ', 'ſ'];
const text = () => some(TEXT, 5);
const TAGS = [
  () => `<title>${text()}</title>`, () => `<TITLE lang="en">${text()}</Title>`, () => `<titlex>${text()}</titlex>`,
  () => `<title>${'😀'.repeat(100)}</title>`, () => `<title>${'a'.repeat(179)}😀</title>`, () => `<title>${text()}`,
  () => `<meta property="og:title" content="${text()}">`, () => `<META PROPERTY="OG:TITLE" CONTENT='${text()}'>`,
  () => `<meta name="og:title" content=${pick(['bare', 'two words', 'a>b', '"q"'])}>`, () => `<meta property="og:title">`,
  () => `<meta property="" name="og:title" content="${text()}">`, () => `<meta name=description content="${text()}">`,
  () => `<meta property="og:description" content="${'d'.repeat(310)}">`, () => `<metadata property="og:title" content="no">`,
  () => `<meta\tproperty = "og:title"\ncontent = "${text()}" />`, () => `<meta property="og:title" content="first" content="second">`,
  () => `<meta property="og:image" content="${pick(['/img.png', 'https://example.com/i.png', 'http://example.com/i.png', 'https://cdn.example.net/i.png', '//example.com/i.png', 'https://127.0.0.1/i.png', 'https://example.com:8443/i.png', 'data:image/png;base64,AA', '', '   ', 'https://example.com/' + 'i'.repeat(2000)])}">`,
  () => `<meta name="twitter:image" content="/t.png">`, () => `<meta property="og:tİtle" content="dotted">`,
  () => `<meta property="og:title" content="${'é'.repeat(200)}">`, () => '<!-- <title>commented</title> -->', () => text(),
];
const PAGES_AT = ['https://example.com/page', 'https://www.example.com/a/b?c=d', 'http://example.com', 'https://bücher.de/x', 'https://example.com./'];
const pages = [];
for (let i = 0; i < count; i++) pages.push({ html: Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(TAGS)()).join(pick(['', '\n', ' '])), href: pick(PAGES_AT) });

const out = {
  links: links.map((raw) => ({ raw, ...outcome(() => today.pageUrl(raw).href) })),
  addresses: addresses.map((address) => ({ address, public: today.publicAddress(address) })),
  decodes: decodes.map((value) => ({ value, decoded: well(today.decode(value)) })),
  metas: pages.slice(0, 50).map(({ html }) => ({ html, key: 'og:title', found: well(today.meta(html, 'og:title')) })),
  pages: pages.map(({ html, href }) => ({ html, href, read: well(today.read(html, href)) })),
};
process.stdout.write(JSON.stringify(out, null, 1) + '\n');
