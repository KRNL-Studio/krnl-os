#!/usr/bin/env node
/* Cases for the port of hub/convex/lib/clientErrors.ts (krnl-api functions/client_errors/scrub.rs):
   random messages and routes made of the pieces the scrubbing patterns look for, each with what
   today's cleanMessage, cleanRoute and fingerprintOf make of it. The Rust tests check every case.

     node tools/scrub-cases.mjs [count] > crates/krnl-api/src/functions/client_errors/scrub_cases.json

   The same seed gives the same cases, so the file only changes when today's code does. Needs Node 22.6
   or later, which reads the TypeScript as it is. */

import { cleanMessage, cleanRoute, fingerprintOf } from '../../hub/convex/lib/clientErrors.ts';

const count = Number(process.argv[2] ?? 400);
let seed = 0x6b726e6c;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const PIECES = [
  'a', 'Z', 'x', '0', '7', '42', '-', '--', '_', '@', '.', ' ', '  ', '\t', '\n', ' ', '\u0085', '﻿',
  ' ', '?', '&', '=', '#', '(', ')', '<', '>', '"', "'", '/', ':', 'é', '😀', 'Value:', 'Validator:',
  'Bearer', 'bearer', 'got', 'forgot', '(in issues:create)', '(in a b)', 'ArgumentValidationError:',
  'ReturnsValidationError:', '3f2b8c1e-1111-4222-8333-444455556666', 'DEADBEEF-0000-4000-8000-00000000000A',
  'k57abc9def0123456789xyz', 'abcdefghijklmnopqrstu', 'abcdefghij012345678', 'ana@example.com', 'x@y', 'b.c',
  'deadbeef', '12345', 'w', 'docs', 'k57zzz9def0123456789',
];

const text = (most) => {
  const n = 1 + Math.floor(random() * most);
  let out = '';
  for (let i = 0; i < n; i++) out += pick(PIECES);
  return out;
};

const cases = [];
for (let i = 0; i < count; i++) {
  const message = text(14);
  const route = (random() < 0.7 ? '/' : '') + text(8);
  const source = random() < 0.5 ? 'browser' : 'server';
  const workspaceId = random() < 0.5 ? text(2) : undefined;
  cases.push({
    message,
    route,
    source,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    cleanMessage: cleanMessage(message),
    cleanRoute: cleanRoute(route),
    fingerprint: await fingerprintOf({ source, workspaceId, message, route }),
  });
}
process.stdout.write(`${JSON.stringify(cases, null, 0).replaceAll('},{', '},\n{')}\n`);
