#!/usr/bin/env node
/* Atlas sharing — the API test suite.
 *
 *   node share/test.mjs                          spawn the dev server on a free port
 *   node share/test.mjs <endpoint> <ownerKey>    run against anything, including production
 *
 * It is written to be safe to point at the live function: everything it creates
 * it names with a recognisable prefix and unpublishes again at the end, whether
 * the run passed or failed. Workspace events cannot be deleted through the API —
 * they are an append-only log — so the events it pushes are tagged
 * `atlas-test` in their ids and belong to a throwaway project that is deleted
 * with a `project.del` event on the way out.
 *
 * Zero dependencies.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- harness

let passed = 0, failed = 0, group = '';
const failures = [];

function section(name) { group = name; console.log(`\n\x1b[1m${name}\x1b[0m`); }

function ok(name, cond, detail) {
  if (cond) { passed++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else {
    failed++;
    failures.push(`${group} › ${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  \x1b[31m✗ ${name}\x1b[0m${detail ? `  ${detail}` : ''}`);
  }
}

const eq = (name, actual, expected) =>
  ok(name, Object.is(actual, expected), Object.is(actual, expected) ? '' : `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);

// ---------------------------------------------------------------- client

let ENDPOINT = '', OWNER_KEY = '';

async function call(action, body, key) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers['x-atlas-owner'] = key;
  const res = await fetch(ENDPOINT, { method: 'POST', headers, body: JSON.stringify({ action, ...body }) });
  let data = null;
  try { data = await res.json(); } catch { /* checked by the caller */ }
  return { status: res.status, data, code: data && data.error && data.error.code };
}

const owner = (action, body) => call(action, body, OWNER_KEY);
const anon = (action, body) => call(action, body, null);

// A 1×1 PNG and a 1×1 GIF, as bytes rather than as claims.
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const GIF_1PX = 'R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';

const STAMP = Date.now().toString(36);
const refFor = what => `atlas-test/${STAMP}/${what}`;
const created = new Set();

async function publish(kind, ref, title, payload) {
  const r = await owner('publish', { kind, ref, title, payload });
  if (r.status === 200) created.add(r.data.token);
  return r;
}

// ---------------------------------------------------------------- the tests

async function testAuth() {
  section('Auth and the shape of failure');

  let r = await anon('publish', { kind: 'note', ref: refFor('x'), title: 'x', payload: { markdown: 'x' } });
  eq('publish without a key is 401', r.status, 401);
  eq('  …with an error code', r.code, 'unauthorized');

  r = await call('publish', { kind: 'note', ref: refFor('x'), title: 'x', payload: { markdown: 'x' } }, 'not-the-real-key-at-all');
  eq('publish with a wrong key is 403', r.status, 403);

  r = await anon('events.pull', {});
  eq('events.pull without a key is 401', r.status, 401);

  r = await anon('inbox', {});
  eq('inbox without a key is 401', r.status, 401);

  r = await anon('get', { token: 'ZZZZZZZZZZZZZZZZZZZZZZZZ' });
  eq('get with an unknown token is 404', r.status, 404);
  eq('  …and says only "Not found"', r.data.error.message, 'Not found');

  r = await anon('get', { token: 'short' });
  eq('a malformed token gets the same 404, not a 400', r.status, 404);

  r = await anon('nonsense', {});
  eq('an unknown action is 400', r.status, 400);

  r = await anon('get', {});
  eq('a missing token is 400', r.status, 400);

  const res = await fetch(ENDPOINT, { method: 'OPTIONS', headers: { origin: 'https://example.com' } });
  ok('OPTIONS preflight succeeds', res.status === 204 || res.status === 200, `status ${res.status}`);
  eq('  allow-origin is *', res.headers.get('access-control-allow-origin'), '*');
  ok('  allows the owner header',
    (res.headers.get('access-control-allow-headers') || '').toLowerCase().includes('x-atlas-owner'));

  const get405 = await fetch(ENDPOINT, { method: 'GET' });
  ok('GET is refused or is not the API', get405.status !== 200 || !(get405.headers.get('content-type') || '').includes('json'),
    `status ${get405.status}`);
}

async function testValidation() {
  section('Input validation and limits');

  let r = await owner('publish', { kind: 'spreadsheet', ref: refFor('v'), title: 't', payload: {} });
  eq('an unknown kind is refused', r.status, 400);

  r = await owner('publish', { kind: 'note', ref: refFor('v'), title: '', payload: { markdown: 'x' } });
  eq('an empty title is refused', r.status, 400);

  r = await owner('publish', { kind: 'note', ref: refFor('v'), title: 'x'.repeat(400), payload: { markdown: 'x' } });
  eq('an over-long title is refused', r.status, 400);

  r = await owner('publish', { kind: 'board', ref: refFor('v'), title: 't', payload: { html: '<p>x</p>' } });
  eq('a board without width/height is refused', r.status, 400);

  r = await owner('publish', {
    kind: 'board', ref: refFor('v'), title: 't',
    payload: { html: '<p>x</p>', css: '', width: 10, height: 10, cards: [{ id: 'a', x: 0, y: 0, w: 'wide', h: 1 }] },
  });
  eq('a card with a non-numeric size is refused', r.status, 400);

  r = await owner('publish', {
    kind: 'note', ref: refFor('v'), title: 't',
    payload: { markdown: 'x', media: ['../../etc/passwd'] },
  });
  eq('a media name with a path in it is refused', r.status, 400);

  r = await owner('publish', {
    kind: 'note', ref: refFor('v'), title: 't',
    payload: { markdown: 'x', media: ['0123456789abcdef.svg'] },
  });
  eq('an svg media name is refused', r.status, 400);

  // 4 MB payload ceiling.
  r = await owner('publish', {
    kind: 'note', ref: refFor('v'), title: 't', payload: { markdown: 'x'.repeat(4 * 1024 * 1024 + 500) },
  });
  eq('a payload over 4 MB is 413', r.status, 413);
  eq('  …with the right code', r.code, 'payload_too_large');
}

async function testNoteShare() {
  section('A note share, end to end');

  const ref = refFor('note');
  let r = await publish('note', ref, 'Test note', { markdown: '# Hello\n\nSome *words*.' });
  eq('publish succeeds', r.status, 200);
  const token = r.data.token;
  ok('the token is at least 22 characters of base64url', /^[A-Za-z0-9_-]{22,64}$/.test(token), token);
  ok('the url carries the token', String(r.data.url).includes('?s=' + token), r.data.url);
  eq('nothing is missing', r.data.missingMedia.length, 0);

  r = await publish('note', ref, 'Test note renamed', { markdown: '# Hello again' });
  eq('republishing the same ref keeps the token', r.data.token, token);

  r = await anon('get', { token });
  eq('get works with no key at all', r.status, 200);
  eq('  …and returns the new markdown', r.data.payload.markdown, '# Hello again');
  eq('  …and the new title', r.data.title, 'Test note renamed');
  ok('  …and a mediaBase', typeof r.data.mediaBase === 'string' && r.data.mediaBase.includes(token), r.data.mediaBase);
  eq('  …and no comments yet', r.data.comments.length, 0);

  return token;
}

async function testComments(token) {
  section('Comments');

  let r = await anon('comment', { token, author: 'Priya', body: 'First!' });
  eq('anyone with the link can comment', r.status, 200);
  const rootId = r.data.comment.id;
  eq('  …and is not badged as the author', r.data.comment.isOwner, false);

  r = await anon('comment', { token, author: 'Priya', body: '' });
  eq('an empty comment is refused', r.status, 400);

  r = await anon('comment', { token, author: '', body: 'x' });
  eq('an empty author is refused', r.status, 400);

  r = await anon('comment', { token, author: 'Priya', body: 'x'.repeat(4100) });
  eq('a comment over 4000 characters is refused', r.status, 400);

  r = await anon('comment', { token, author: 'Sam', body: 'Reply', parentId: rootId });
  eq('a reply is accepted', r.status, 200);
  eq('  …and keeps its parent', r.data.comment.parentId, rootId);
  const replyId = r.data.comment.id;

  r = await anon('comment', { token, author: 'Sam', body: 'Reply to a reply', parentId: replyId });
  eq('a reply to a reply is flattened into the thread', r.data.comment.parentId, rootId);

  r = await anon('comment', { token, author: 'Sam', body: 'x', parentId: '11111111-1111-1111-1111-111111111111' });
  eq('a parentId from another item is refused', r.status, 400);

  r = await owner('reply', { token, body: 'Thanks!', parentId: rootId });
  eq('the owner can reply', r.status, 200);
  eq('  …and is badged as the author', r.data.comment.isOwner, true);

  r = await anon('reply', { token, body: 'I am the owner, honest' });
  eq('a stranger cannot use reply', r.status, 401);

  r = await owner('resolve', { commentId: rootId, resolved: true });
  eq('the owner can resolve a thread', r.status, 200);

  r = await anon('resolve', { commentId: rootId, resolved: false });
  eq('a stranger cannot resolve', r.status, 401);

  r = await anon('get', { token });
  eq('every comment comes back with the item', r.data.comments.length, 4);
  const root = r.data.comments.find(c => c.id === rootId);
  eq('  …and the resolved flag stuck', root.resolved, true);
  ok('  …oldest first',
    r.data.comments.every((c, i, a) => i === 0 || Date.parse(a[i - 1].createdAt) <= Date.parse(c.createdAt)));

  r = await owner('inbox', {});
  eq('inbox reaches the owner', r.status, 200);
  ok('  …and carries these comments', r.data.comments.filter(c => c.token === token).length >= 4);
  ok('  …with the share title on each', r.data.comments.every(c => typeof c.title === 'string'));

  r = await owner('inbox', { since: new Date(Date.now() + 60000).toISOString() });
  eq('inbox honours `since`', r.data.comments.filter(c => c.token === token).length, 0);

  r = await owner('inbox', { since: 'not a date' });
  eq('a bad `since` is refused', r.status, 400);
}

async function testRateLimit() {
  section('Rate limiting (30 comments per link per hour)');

  const ref = refFor('rate');
  const r0 = await publish('note', ref, 'Rate limit', { markdown: 'x' });
  const token = r0.data.token;

  let limited = 0, accepted = 0;
  for (let i = 0; i < 34; i++) {
    const r = await anon('comment', { token, author: 'Flood', body: 'spam ' + i });
    if (r.status === 200) accepted++;
    else if (r.status === 429) limited++;
    else return ok('the flood produced only 200s and 429s', false, `status ${r.status} at ${i}`);
  }
  eq('exactly 30 got through', accepted, 30);
  ok('the rest were rate limited', limited === 4, `limited ${limited}`);

  await owner('unpublish', { token });
  created.delete(token);
}

async function testMedia() {
  section('Media upload, missingMedia and the mime allow-list');

  const ref = refFor('board');
  const name = 'a1b2c3d4e5f60718.png';
  const other = 'ffeeddccbbaa9988.gif';

  let r = await publish('board', ref, 'Test board', {
    html: '<div class="card" data-c="c1"><div class="cmp text"><span>Hi</span></div></div>',
    css: ':root{--canvas:#EEE}', width: 800, height: 600,
    cards: [{ id: 'c1', x: 40, y: 40, w: 200, h: 90 }],
    media: [name, other],
  });
  eq('a board publishes', r.status, 200);
  const token = r.data.token;
  eq('both files are reported missing', r.data.missingMedia.length, 2);

  r = await owner('media', { token, name, mime: 'image/png', data: PNG_1PX });
  eq('a png uploads', r.status, 200);
  ok('  …and comes back as a URL under the token', String(r.data.url).includes(token + '/' + name), r.data.url);

  r = await publish('board', ref, 'Test board', {
    html: '<div class="card" data-c="c1"></div>', css: '', width: 800, height: 600,
    cards: [{ id: 'c1', x: 40, y: 40, w: 200, h: 90 }],
    media: [name, other],
  });
  eq('republishing now reports only the one still missing', r.data.missingMedia.length, 1);
  eq('  …and it is the right one', r.data.missingMedia[0], other);

  r = await owner('media', { token, name: 'evil.svg', mime: 'image/svg+xml', data: PNG_1PX });
  eq('an svg is refused', r.status, 400);

  r = await owner('media', { token, name: 'notahash.png', mime: 'image/png', data: PNG_1PX });
  eq('a name that is not a hex digest is refused', r.status, 400);

  r = await owner('media', { token, name: '../../escape.png', mime: 'image/png', data: PNG_1PX });
  eq('a name with a path in it is refused', r.status, 400);

  r = await owner('media', { token, name, mime: 'text/html', data: PNG_1PX });
  eq('a mime outside the allow-list is 415', r.status, 415);

  r = await owner('media', { token, name, mime: 'image/gif', data: PNG_1PX });
  eq('a mime that disagrees with the extension is refused', r.status, 400);

  r = await owner('media', { token, name: other, mime: 'image/gif', data: PNG_1PX });
  eq('a png claiming to be a gif is caught by its magic bytes', r.status, 400);

  r = await owner('media', { token, name: other, mime: 'image/gif', data: GIF_1PX });
  eq('the real gif uploads', r.status, 200);

  // 11.5 M characters of base64 decode to ~8.6 MB, over the per-file ceiling but
  // still under the whole-request one, so this tests the file limit and not the
  // transport.
  r = await owner('media', { token, name, mime: 'image/png', data: 'A'.repeat(11500000) });
  eq('a file over 8 MB is 413', r.status, 413);

  try {
    r = await owner('media', { token, name, mime: 'image/png', data: 'A'.repeat(13 * 1024 * 1024) });
    eq('a request over 12 MB is 413', r.status, 413);
  } catch (e) {
    // Some hosts cut an oversized upload off at the edge before it reaches us.
    ok('a request over 12 MB is refused', true, 'refused at the transport: ' + e.message);
  }

  r = await anon('media', { token, name, mime: 'image/png', data: PNG_1PX });
  eq('a stranger cannot upload', r.status, 401);

  return token;
}

async function testMediaServed(token) {
  section('Media is actually readable');
  const r = await anon('get', { token });
  const url = r.data.mediaBase + '/a1b2c3d4e5f60718.png';
  try {
    const res = await fetch(url);
    ok('the uploaded png fetches over plain HTTP', res.ok, `status ${res.status} for ${url}`);
    const type = res.headers.get('content-type') || '';
    ok('  …and is served as an image', type.startsWith('image/'), type);
  } catch (e) {
    ok('the uploaded png fetches over plain HTTP', false, String(e.message));
  }
}

async function testEvents() {
  section('The workspace log (§6)');

  const projectId = 'p_test_' + STAMP;
  const ev = (eid, fields) => ({ eid: `atlas-test-${STAMP}-${eid}`, t: Date.now(), by: 'me', ...fields });

  let r = await owner('events.pull', {});
  eq('pull works', r.status, 200);
  const startSeq = r.data.seq;
  ok('  …and reports a seq', Number.isFinite(startSeq), String(startSeq));

  r = await owner('events.push', {
    events: [
      ev('p1', { ev: 'project.put', id: projectId, patch: { name: 'Atlas test project', status: 'active' } }),
      ev('t1', { ev: 'task.put', id: 't_' + STAMP + '_1', patch: { title: 'Mine', projectId, assignee: '@Priya', status: 'todo', due: '2030-01-01' } }),
      ev('t2', { ev: 'task.put', id: 't_' + STAMP + '_2', patch: { title: 'Not yours', projectId, assignee: 'me', status: 'todo' } }),
    ],
  });
  eq('push accepts a batch', r.status, 200);
  eq('  …and inserted all three', r.data.inserted, 3);
  ok('  …and moved the seq on', r.data.seq > startSeq, `${startSeq} -> ${r.data.seq}`);
  const afterPush = r.data.seq;

  r = await owner('events.push', {
    events: [ev('p1', { ev: 'project.put', id: projectId, patch: { name: 'Renamed by a retry' } })],
  });
  eq('pushing the same eid again inserts nothing', r.data.inserted, 0);
  eq('  …and does not move the seq', r.data.seq, afterPush);

  r = await owner('events.pull', { since: startSeq });
  eq('pull since a seq returns only what is new', r.data.events.length, 3);
  ok('  …in ascending seq order', r.data.events.every((e, i, a) => i === 0 || a[i - 1].seq < e.seq));
  ok('  …with the original fields intact', r.data.events[0].patch.name === 'Atlas test project');
  ok('  …and an eid on each', r.data.events.every(e => typeof e.eid === 'string'));

  r = await owner('events.pull', { since: r.data.seq });
  eq('pulling from the head returns nothing', r.data.events.length, 0);

  r = await owner('events.push', { events: [{ t: Date.now(), ev: 'task.put', id: 'x' }] });
  eq('an event with no eid is refused', r.status, 400);

  r = await owner('events.push', { events: [ev('bad1', { ev: 'not an event name', id: 'x' })] });
  eq('an event with a malformed ev is refused', r.status, 400);

  r = await owner('events.push', { events: [{ eid: 'e', ev: 'task.put', by: 'me' }] });
  eq('an event with no timestamp is refused', r.status, 400);

  r = await owner('events.push', {
    events: [ev('big', { ev: 'task.put', id: 'x', patch: { notes: 'x'.repeat(70 * 1024) } })],
  });
  eq('an event over 64 KB is 413', r.status, 413);

  r = await owner('events.push', { events: new Array(600).fill(0).map((_, i) => ev('bulk' + i, { ev: 'agent.ping', agent: 'a' })) });
  eq('more than 500 events in one push is refused', r.status, 400);

  r = await owner('events.push', { events: 'nope' });
  eq('a non-array is refused', r.status, 400);

  return projectId;
}

async function testLiveProject(projectId) {
  section('A live project share');

  let r = await owner('publish', { kind: 'project', ref: refFor('missing'), title: 'Ghost', payload: { projectId: 'p_does_not_exist' } });
  eq('publishing a project that is not in the workspace is refused', r.status, 400);

  r = await publish('project', refFor('project'), 'Atlas test project', { projectId });
  eq('publishing a real project succeeds', r.status, 200);
  const token = r.data.token;

  r = await anon('get', { token });
  eq('anyone with the link can read it', r.status, 200);
  eq('  …and it is the live project', r.data.payload.project.id, projectId);
  eq('  …with both tasks', r.data.payload.tasks.length, 2);
  ok('  …and people picked out of the assignees', r.data.payload.people.includes('@Priya'), JSON.stringify(r.data.payload.people));
  eq('  …and no comments, because a project has a message board', r.data.comments.length, 0);

  r = await anon('comment', { token, author: 'Priya', body: 'x' });
  eq('commenting on a project link is refused', r.status, 400);

  const taskId = 't_' + STAMP + '_1';

  r = await anon('task', { token, author: 'Sam', taskId, status: 'done' });
  eq('someone the task is not assigned to is refused', r.status, 403);

  r = await anon('task', { token, author: 'Priya', taskId, status: 'flying' });
  eq('an invalid status is refused', r.status, 400);

  r = await anon('task', { token, author: 'Priya', taskId: 't_' + STAMP + '_2', status: 'done' });
  eq('a task assigned to Rohit is refused', r.status, 403);

  r = await anon('task', { token, author: 'Priya', taskId: 'no_such_task', status: 'done' });
  eq('an unknown task id is 404, not a hint', r.status, 404);

  r = await anon('task', { token, author: 'priya', taskId, status: 'doing' });
  eq('the assignee match ignores case', r.status, 200);

  r = await anon('get', { token });
  const t1 = r.data.payload.tasks.find(t => t.id === taskId);
  eq('the change shows on the link immediately', t1.status, 'doing');

  r = await owner('events.pull', { since: 0 });
  const mine = r.data.events.filter(e => e.ev === 'task.put' && e.id === taskId && e.by === '@priya');
  ok('and it arrives in the workspace as an event by @priya', mine.length === 1, `found ${mine.length}`);

  r = await anon('message', { token, author: 'Priya', text: 'Starting on this now.' });
  eq('a collaborator can write to the message board', r.status, 200);
  const msgId = r.data.id;

  r = await anon('message', { token, author: 'Priya', text: 'And a reply', replyTo: msgId });
  eq('a reply is accepted', r.status, 200);

  r = await anon('message', { token, author: 'Priya', text: 'x', replyTo: 'm_not_real' });
  eq('a replyTo from nowhere is refused', r.status, 400);

  r = await anon('message', { token, author: 'Priya', text: '' });
  eq('an empty message is refused', r.status, 400);

  r = await anon('message', { token, author: '@Sneaky', text: 'hi' });
  eq('an author containing @ is refused', r.status, 400);

  r = await anon('get', { token });
  eq('both messages are on the board', r.data.payload.messages.length, 2);
  eq('  …attributed to the collaborator', r.data.payload.messages[0].by, '@Priya');
  ok('  …oldest first', r.data.payload.messages[0].created <= r.data.payload.messages[1].created);
  ok('  …and the collaborator is now one of the people', r.data.payload.people.includes('@Priya'));

  r = await owner('events.pull', { since: 0 });
  ok('the messages are workspace events too', r.data.events.some(e => e.ev === 'msg.put' && e.by === '@Priya'));

  // Everything a project link can do needs a live project behind it.
  await owner('events.push', {
    events: [{ eid: `atlas-test-${STAMP}-arch`, t: Date.now(), by: 'me', ev: 'project.put', id: projectId, patch: { status: 'archived' } }],
  });
  r = await anon('get', { token });
  eq('archiving the project takes the link down', r.status, 404);
  await owner('events.push', {
    events: [{ eid: `atlas-test-${STAMP}-unarch`, t: Date.now(), by: 'me', ev: 'project.put', id: projectId, patch: { status: 'active' } }],
  });

  return token;
}

async function testUnpublish(noteToken, boardToken, projectToken) {
  section('Unpublish, and what is left behind');

  let r = await anon('unpublish', { token: noteToken });
  eq('a stranger cannot unpublish', r.status, 401);

  r = await anon('get', { token: boardToken });
  const mediaUrl = r.data.mediaBase + '/a1b2c3d4e5f60718.png';

  for (const [label, token] of [['note', noteToken], ['board', boardToken], ['project', projectToken]]) {
    const u = await owner('unpublish', { token });
    eq(`${label} unpublishes`, u.status, 200);
    created.delete(token);
    const g = await anon('get', { token });
    eq(`  …and the link is 404 afterwards`, g.status, 404);
    const again = await owner('unpublish', { token });
    eq(`  …and unpublishing twice is the same 404`, again.status, 404);
  }

  try {
    const res = await fetch(mediaUrl);
    ok('the board media is gone from storage too', !res.ok, `still ${res.status} at ${mediaUrl}`);
  } catch {
    ok('the board media is gone from storage too', true);
  }

  const inbox = await owner('inbox', {});
  ok('the unpublished shares left no comments in the inbox',
    inbox.data.comments.every(c => c.token !== noteToken && c.token !== boardToken));
}

/**
 * viewer.js is a classic browser script. Run it in a VM with just enough of a
 * browser for its top level, and the pure half — markdown, camera, hit testing,
 * threading — can be tested here rather than only by eye.
 *
 * sanitizeBoardHTML needs a real DOMParser and is therefore NOT covered here; it
 * is checked in a browser instead.
 */
function loadViewer() {
  const src = fs.readFileSync(path.join(HERE, 'viewer', 'viewer.js'), 'utf8');
  const sandbox = {
    console,
    location: { href: 'https://example.test/atlas-share/', origin: 'https://example.test', search: '' },
    document: { getElementById: () => null, readyState: 'complete', addEventListener() {} },
    navigator: { onLine: true },
    setTimeout, clearTimeout, setInterval, clearInterval,
    fetch, URL, URLSearchParams, TextEncoder, crypto,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'viewer.js' });
  return sandbox.window.AtlasViewer;
}

function testPure() {
  section("The viewer's pure functions");
  const V = loadViewer();
  ok('viewer.js loads outside a browser', !!V);
  if (!V) return;

  // --- markdown, the §1.2 subset
  const md = (s, base) => V.renderMarkdown(s, base);

  ok('escapes before it transforms', !md('<script>alert(1)</script>').includes('<script'), md('<script>alert(1)</script>'));
  ok('an image tag in the source stays text', md('<img src=x onerror=alert(1)>').includes('&lt;img'), md('<img src=x onerror=alert(1)>'));
  eq('# becomes h2 (h1 is the share title)', md('# Title'), '<h2>Title</h2>');
  eq('### becomes h4', md('### Small'), '<h4>Small</h4>');
  ok('paragraphs wrap', md('Just words.') === '<p>Just words.</p>', md('Just words.'));
  ok('bold works', md('a **b** c').includes('<strong>b</strong>'));
  ok('italic works', md('a *b* c').includes('<em>b</em>'));
  ok('code spans are literal', md('use `<b>x</b>`').includes('<code>&lt;b&gt;x&lt;/b&gt;</code>'), md('use `<b>x</b>`'));
  ok('bullets become a list', md('- one\n- two') === '<ul><li>one</li><li>two</li></ul>', md('- one\n- two'));
  ok('numbered lists become ol', md('1. one\n2. two').startsWith('<ol>'));
  ok('checklists get a box', md('- [x] done\n- [ ] not').includes('class="done"'));
  ok('quotes become blockquote', md('> quoted').startsWith('<blockquote>'));
  ok('--- becomes a rule', md('---') === '<hr>', md('---'));
  ok('fenced code is escaped', md('```\n<b>hi</b>\n```').includes('<code>&lt;b&gt;hi&lt;/b&gt;</code>'), md('```\n<b>hi</b>\n```'));
  ok('a fence with a language is kept', md('```js\nx\n```').includes('data-lang="js"'));

  const link = md('[text](https://example.com/a?b=1&c=2)');
  ok('http links render', link.includes('href="https://example.com/a?b=1&amp;c=2"'), link);
  ok('  …with rel=noopener and target=_blank', link.includes('rel="noopener noreferrer nofollow"') && link.includes('target="_blank"'));
  const js = md('[click](javascript:alert(1))');
  ok('javascript: links become plain text', !js.includes('href'), js);
  const dataUrl = md('[click](data:text/html,<script>alert(1)</script>)');
  ok('data: links become plain text', !dataUrl.includes('href'), dataUrl);
  ok('mailto is allowed', md('[mail](mailto:a@b.com)').includes('href="mailto:a@b.com"'));
  const weird = md('[x](\u0001javascript:alert(1))');
  ok('a control character cannot smuggle javascript: in', !weird.includes('href'), weird);

  const img = md('![a picture](media/abc123.png)', 'https://cdn.test/t');
  ok('images resolve against mediaBase', img.includes('src="https://cdn.test/t/abc123.png"'), img);
  ok('  …and stand alone as a figure', img.startsWith('<figure>'), img);
  const badImg = md('![x](../../secret.png)', 'https://cdn.test/t');
  ok('an image outside media/ is dropped', !badImg.includes('<img'), badImg);
  eq('mediaUrl leaves absolute URLs alone', V.mediaUrl('https://x.test/a.png', 'https://cdn.test/t'), 'https://x.test/a.png');
  eq('mediaUrl refuses anything else', V.mediaUrl('/etc/passwd', 'https://cdn.test/t'), null);

  eq('safeLink passes https', V.safeLink('https://a.test/x'), 'https://a.test/x');
  eq('safeLink refuses javascript:', V.safeLink('javascript:alert(1)'), null);
  eq('safeLink refuses JaVaScRiPt:', V.safeLink('JaVaScRiPt:alert(1)'), null);
  eq('safeLink refuses a relative path', V.safeLink('/x'), null);

  // --- camera
  const { Cam } = V;
  let cam = Cam.fit(1000, 800, 2000, 1000, 40);
  ok('fit never scales past 1.25', cam.k <= 1.25);
  ok('fit shows the whole board', 2000 * cam.k <= 1000 && 1000 * cam.k <= 800, JSON.stringify(cam));
  ok('fit centres it', Math.abs(cam.x - (1000 - 2000 * cam.k) / 2) < 0.001);

  cam = { x: 0, y: 0, k: 1 };
  const z = Cam.zoomAt(cam, 300, 200, 2);
  const back = Cam.toWorld(z, 300, 200);
  const before = Cam.toWorld(cam, 300, 200);
  ok('zoom about a point keeps that point still', Math.abs(back.x - before.x) < 1e-9 && Math.abs(back.y - before.y) < 1e-9,
    `${JSON.stringify(before)} vs ${JSON.stringify(back)}`);
  eq('zoom doubles the scale', z.k, 2);
  ok('zoom is clamped at the top', Cam.zoomAt({ x: 0, y: 0, k: 3.9 }, 0, 0, 100).k <= 4);
  ok('zoom is clamped at the bottom', Cam.zoomAt({ x: 0, y: 0, k: 0.05 }, 0, 0, 0.001).k >= 0.04);

  const roundTrip = Cam.toScreen(z, back.x, back.y);
  ok('toWorld and toScreen are inverses', Math.abs(roundTrip.x - 300) < 1e-9 && Math.abs(roundTrip.y - 200) < 1e-9);

  const far = Cam.clamp({ x: 99999, y: 99999, k: 1 }, 800, 600, 2000, 1000);
  ok('the board cannot be dragged off screen', far.x < 800 && far.y < 600, JSON.stringify(far));

  // --- hit testing
  const cards = [
    { id: 'a', x: 0, y: 0, w: 100, h: 100 },
    { id: 'b', x: 50, y: 50, w: 100, h: 100 },
  ];
  eq('a point inside one card finds it', V.cardAt(cards, 10, 10).id, 'a');
  eq('an overlap finds the one painted last', V.cardAt(cards, 60, 60).id, 'b');
  eq('a point outside every card finds nothing', V.cardAt(cards, 500, 500), null);
  eq('the edge counts as inside', V.cardAt(cards, 100, 100).id, 'b');

  // --- threading and grouping
  const comments = [
    { id: '1', parentId: null, anchor: 'c1', createdAt: '2026-01-01T10:00:00Z' },
    { id: '2', parentId: '1', anchor: 'c1', createdAt: '2026-01-01T11:00:00Z' },
    { id: '3', parentId: null, anchor: null, createdAt: '2026-01-01T09:00:00Z' },
  ];
  const threads = V.threadComments(comments);
  eq('threads are roots only', threads.length, 2);
  eq('  …oldest first', threads[0].root.id, '3');
  eq('  …with replies attached', threads[1].replies.length, 1);
  const counts = V.countByAnchor(comments);
  eq('anchors are counted for the pins', counts.get('c1'), 2);
  eq('  …and the whole-item ones are not', counts.get(null), undefined);

  eq('“me” reads as Rohit', V.speaker('me').name, 'Rohit');
  eq('  …and is the author', V.speaker('me').kind, 'owner');
  eq('“@Priya” is a person', V.speaker('@Priya').kind, 'person');
  eq('  …shown without the @', V.speaker('@Priya').name, 'Priya');
  eq('“claude-code” is an agent', V.speaker('claude-code').kind, 'agent');

  const groups = V.groupTasks([{ status: 'done' }, { status: 'todo' }, { status: 'todo' }]);
  eq('tasks group by status in order', groups.map(g => g.status).join(','), 'todo,doing,blocked,done');
  eq('  …with the right counts', groups[0].tasks.length, 2);

  ok('a date in the past is overdue', V.isOverdue('2000-01-01'));
  ok('a date far ahead is not', !V.isOverdue('2999-01-01'));
  ok('no date is not overdue', !V.isOverdue(null));
}

// ---------------------------------------------------------------- cleanup

async function cleanup(projectId) {
  section('Cleaning up');
  let left = 0;
  for (const token of created) {
    const r = await owner('unpublish', { token });
    if (r.status !== 200 && r.status !== 404) left++;
  }
  eq('every share this run created is unpublished', left, 0);

  if (projectId) {
    const r = await owner('events.push', {
      events: [{ eid: `atlas-test-${STAMP}-cleanup`, t: Date.now(), by: 'me', ev: 'project.del', id: projectId }],
    });
    eq('the test project is deleted from the workspace', r.status, 200);
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const [argEndpoint, argKey] = process.argv.slice(2);
  let child = null;

  if (argEndpoint) {
    ENDPOINT = argEndpoint.replace(/\/+$/, '');
    OWNER_KEY = argKey || process.env.ATLAS_OWNER_KEY || 'dev-owner-key';
    console.log(`Testing \x1b[1m${ENDPOINT}\x1b[0m`);
  } else {
    OWNER_KEY = process.env.ATLAS_OWNER_KEY || 'dev-owner-key';
    const dataFile = path.join(HERE, '.dev', `test-${process.pid}.json`);
    child = spawn(process.execPath, [path.join(HERE, 'dev-server.mjs'), '--port', '0', '--data', dataFile], {
      env: { ...process.env, ATLAS_OWNER_KEY: OWNER_KEY },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    ENDPOINT = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the dev server did not start')), 10000);
      let buf = '';
      child.stdout.on('data', d => {
        buf += d;
        const m = /dev server\s+(http:\/\/\S+)/.exec(buf);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
    });
    console.log(`Testing the dev server at \x1b[1m${ENDPOINT}\x1b[0m`);
  }

  let projectId = null;
  try {
    await testPure();
    await testAuth();
    await testValidation();
    const noteToken = await testNoteShare();
    await testComments(noteToken);
    await testRateLimit();
    const boardToken = await testMedia();
    await testMediaServed(boardToken);
    projectId = await testEvents();
    const projectToken = await testLiveProject(projectId);
    await testUnpublish(noteToken, boardToken, projectToken);
  } catch (e) {
    failed++;
    failures.push(`the run stopped early — ${e && e.stack ? e.stack : e}`);
    console.log(`\n\x1b[31mThe run stopped: ${e && e.message}\x1b[0m`);
  } finally {
    try { await cleanup(projectId); } catch (e) { console.log('cleanup failed:', e.message); }
    if (child) child.kill('SIGTERM');
  }

  console.log(`\n\x1b[1m${passed} passed, ${failed} failed\x1b[0m`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  · ' + f);
  }
  process.exit(failed ? 1 : 0);
}

main();
