/* filesAccess: a page's attachments as far as both backends reach them alike: reading and listing,
   attaching and taking off with each refusal, by the owner, by a member shut out of a page's folder
   and by someone in no workspace, the download route refusing links it did not sign, and the
   attachment routes refusing what they are sent before an upload starts.
   No call here stores a file: an upload goes on with the key its start answers, which is random on
   each side, so a file cannot be made alike on both sides. The Rust tests
   (functions/files_access/tests.rs, attachments/tests.rs) cover uploads, stored files and their links,
   and so the two cases of KOB-406 and KOB-407 that need one: a page refused a file another page
   holds, and an upload from another workspace. What is here is the check a write makes of the files
   its content names: a file no page holds, and an id of another table, are let through alike.
   In a workspace of its own, made by ann, so the setup's workspace keeps the people it had. */

import { by, http, jobs, m, missing, q, signIn, step } from './lib.mjs';

const NO_DOC = missing(10005);
const NO_FILE = missing(540);
const ann = (s) => by('ann', s);
const fay = (s) => by('fay', s);
const gus = (s) => by('gus', s);
const office = (s) => ({ workspaceId: s.fws });
const page = (keep, title, more = () => ({})) => ann(m('docs:create', (s) => ({ workspaceId: s.fws, title, ...more(s) }), keep));
const list = (doc) => q('filesAccess:list', (s) => ({ docId: doc(s) }));
const read = (file) => q('filesAccess:read', () => ({ storageId: file }));
const attach = (doc) => m('filesAccess:attach', (s) => ({ docId: doc(s), storageId: NO_FILE, name: 'Plan.pdf' }));
const detach = (doc) => m('filesAccess:detach', (s) => ({ docId: doc(s), storageId: NO_FILE }));
const copy = (doc) => m('filesAccess:copy', (s) => ({ docId: doc(s), storageId: NO_FILE }));
const copyBatch = (ids) => ann(m('filesAccess:copyBatch', (s) => ({ docId: s.open, storageIds: ids })));

/** The owner's own pages: an open one, one in a folder only they may enter, and an archived one. */
function owner() {
  return [
    signIn('ann'),
    ann(m('workspaces:create', () => ({ name: 'Files' }), 'fws')),
    ann(m('projects:create', (s) => ({ workspaceId: s.fws, name: 'Papers' }), 'papers')),
    ann(q('workspaces:get', office, 'ann', (v) => v.me._id)),
    ann(m('folders:create', (s) => ({ projectId: s.papers, name: 'Private' }), 'shut')),
    page('open', 'Open page'),
    page('closed', 'Shut page', (s) => ({ projectId: s.papers, folderId: s.shut })),
    page('old', 'Old page'),
    jobs(),
    ann(m('docs:update', (s) => ({ docId: s.old, archived: true }))),
    ann(m('folders:setAccess', (s) => ({ folderId: s.shut, members: [s.ann] }))),
    ann(list((s) => s.open)),
    ann(list((s) => s.closed)),
    ann(list((s) => s.old)),
    ann(list(() => NO_DOC)),
    ann(read(NO_FILE)),
    // No such upload, an archived page, no such page.
    ann(attach((s) => s.open)),
    ann(attach((s) => s.closed)),
    ann(attach((s) => s.old)),
    ann(attach(() => NO_DOC)),
    ann(copy((s) => s.open)),
    ann(copy((s) => s.old)),
    copyBatch([]),
    copyBatch(Array(21).fill(NO_FILE)),
    copyBatch([NO_FILE]),
    // A write may name a file no page holds, by link or by image, and an id of another table.
    ann(step('action', 'docs:write', (s) => ({ docId: s.open, mode: 'append',
      markdown: `![Plan](atlas://file/${NO_FILE}) and https://x/api/storage/p?storageId=${NO_DOC}` }))),
    ann(step('action', 'docs:write', (s) => ({ docId: s.open, mode: 'append',
      blocks: [{ type: 'image', props: { url: `atlas://file/${NO_FILE}` } }] }))),
    ann(q('docs:get', (s) => ({ docId: s.open }))),
    // Nothing is attached, even to a page that shows the file.
    ann(detach((s) => s.open)),
    ann(detach((s) => s.old)),
    ann(detach(() => NO_DOC)),
  ];
}

/** A member let in by a code, shut out of the folder, and someone in no workspace at all. */
function others() {
  return [
    ann(m('rooms:createCode', office, 'code', (v) => v.display)),
    signIn('fay'),
    fay(m('rooms:enter', (s) => ({ code: s.code }))),
    fay(list((s) => s.open)),
    fay(list((s) => s.closed)),
    fay(read(NO_FILE)),
    fay(attach((s) => s.closed)),
    fay(detach((s) => s.closed)),
    fay(copy((s) => s.closed)),
    fay(attach((s) => s.open)),
    fay(detach((s) => s.open)),
    signIn('gus'),
    gus(list((s) => s.open)),
    gus(read(NO_FILE)),
    gus(attach((s) => s.open)),
    gus(detach((s) => s.open)),
  ];
}

/** What only the server calls is no function the UI can, and download links it did not sign are
 *  refused before anything is read. */
function server() {
  const file = `/api/storage/some-file?storageId=${NO_FILE}`;
  return [
    ann(q('filesAccess:authorize', () => ({ storageId: NO_FILE }))),
    ann(q('filesAccess:canUpload', (s) => ({ docId: s.open }))),
    http('storage:download', () => file),
    http('storage:download', () => `${file}&token=forged`),
    http('storage:download', () => `${file}&token=bm90LXNpZ25lZA.c2lnbmF0dXJl`),
    http('storage:download', () => `${file}&token=a.b.c`),
    http('storage:download', () => '/api/storage/some-file/'),
    http('storage:download', () => '/api/storage/upload'),
    http('storage:download', () => '/api/storage/nested/path?token=a.b'),
  ];
}

/** The attachment routes (hub/server/files.ts:281-355) before an upload starts: no sign-in, the
 *  requests start refuses and the pages it refuses them for, and chunk and finish requests that
 *  carry no upload key or name no upload. */
function uploads() {
  const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const NO_UPLOAD = '00000000-0000-4000-8000-000000000000';
  const KEY = { 'x-atlas-upload-key': 'k'.repeat(43) };
  const send = (url, method, more = {}) => ({ url, method, signIn: true, ...more });
  const start = (body) => send('/api/attachments/start', 'POST', { headers: { 'content-type': 'application/json' }, body });
  const file = (over) => (s) => start(JSON.stringify({ docId: s.open, name: 'Plan.pdf', contentType: 'application/pdf', sha256: EMPTY, size: 0, ...over(s) }));
  const chunk = (n, more) => () => send(`/api/attachments/${NO_UPLOAD}/chunk/${n}`, 'PUT', { body: 'x', ...more });
  const finish = (more) => () => send(`/api/attachments/${NO_UPLOAD}/finish`, 'POST', { headers: KEY, ...more });
  return [
    http('attachments:start', () => ({ ...start('{}'), signIn: false })),
    ann(http('attachments:start', () => start('{'))),
    ann(http('attachments:start', () => start('null'))),
    ann(http('attachments:start', file(() => ({ size: 1.5 })))),
    ann(http('attachments:start', file(() => ({ size: 100 * 1024 * 1024 + 1 })))),
    ann(http('attachments:start', file(() => ({ sha256: 'not a digest' })))),
    ann(http('attachments:start', file(() => ({ docId: NO_DOC })))),
    ann(http('attachments:start', file((s) => ({ docId: s.papers })))),
    ann(http('attachments:start', file((s) => ({ docId: s.old })))),
    ann(http('attachments:start', file(() => ({ contentType: 'pdf' })))),
    fay(http('attachments:start', file((s) => ({ docId: s.closed })))),
    gus(http('attachments:start', file(() => ({})))),
    ann(http('attachments:start', () => send('/api/attachments/start', 'GET'))),
    ann(http('attachments:chunk', chunk(0))),
    ann(http('attachments:chunk', chunk(0, { headers: KEY }))),
    ann(http('attachments:chunk', chunk('01', { headers: KEY }))),
    ann(http('attachments:finish', finish({ body: 'x' }))),
    ann(http('attachments:finish', finish())),
  ];
}

export default [...owner(), ...others(), ...server(), ...uploads()];
