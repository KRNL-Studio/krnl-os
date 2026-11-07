/* prosemirror: the editor's sync API. Loading a page (getSnapshot, latestVersion, getSteps), typing
   batches with their version checks, rebases and refusals, a second person's typing, snapshot
   uploads, and who may call each.
   The page's blocks all have ids the script gives: the seed's first block has a random id, inside
   the content and step text, which the harness does not name. So the page is replaced first, and
   nothing asks for a snapshot or steps from before that write. That leaves out a snapshot asked for
   at a version older than the newest, which is the seed's original (the core's tests cover it).
   Typing waits SETTLE_MS (2 seconds) before prosemirror:settle records it, and jobs() does not wait
   for a job set for later. The calls that read pending typing come straight after it, and a second
   person's batch then records it at once, as it would if the job had already run. */

import { by, jobs, m, missing, q, signIn, step } from './lib.mjs';

const NO_DOC = missing(10005);
const text = (value) => [{ type: 'text', text: value, styles: {} }];
const page = (more = () => ({})) => (s) => ({ id: s.pmPage, ...more(s) });
const snapshot = (more, keep) => q('prosemirror:getSnapshot', page(more), keep);
const latest = (keep) => q('prosemirror:latestVersion', page(), keep);
const steps = (version) => q('prosemirror:getSteps', page(() => ({ version })));
const submit = (version, sent, clientId = 'editor') =>
  m('prosemirror:submitSteps', page((s) => ({ version: version(s), clientId, steps: sent })));
const upload = (version, content) =>
  m('prosemirror:submitSnapshot', page((s) => ({ version: version(s), content: content(s) })));
/** A new block at the top of the page: a step that applies whatever the page holds below it. */
const insert = (id, words) =>
  JSON.stringify({
    stepType: 'replace',
    from: 1,
    to: 1,
    slice: {
      content: [
        {
          type: 'blockContainer',
          attrs: { id },
          content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }],
        },
      ],
    },
  });
/** A page that is not the live one, and content that is no page at all. */
const other = () =>
  JSON.stringify({
    type: 'doc',
    content: [
      {
        type: 'blockGroup',
        content: [
          {
            type: 'blockContainer',
            attrs: { id: 'pm-upload' },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Not what was accepted.' }] }],
          },
        ],
      },
    ],
  });
const broken = () => JSON.stringify({ type: 'doc', content: [{ type: 'blockGroup', content: [] }] });

/** A page whose content holds only the script's block ids, then a second member. */
function setup() {
  return [
    m('docs:create', (s) => ({ workspaceId: s.ws, title: 'Editor sync' }), 'pmPage'),
    jobs(),
    // The seed wrote revision 1.
    step('action', 'docs:write', (s) => ({
      docId: s.pmPage,
      blocks: [{ id: 'pm-intro', type: 'paragraph', content: text('Written by the API.') }],
      expectedRevision: 1,
    })),
    m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'pmCode', (v) => v.display),
    signIn('pmem'),
    by('pmem', m('rooms:enter', (s) => ({ code: s.pmCode }))),
  ];
}

/** What an editor reads when it opens the page. */
function loading() {
  return [
    latest('pmVersion'),
    snapshot(),
    snapshot(() => ({ version: 99 })),
    snapshot(() => ({ version: 0 })),
    // The API write's step, from the seed's version.
    steps(1),
    steps(2),
    // Version 1 is the seed's snapshot, not a step.
    steps(0),
  ];
}

/** One person's typing, read while it waits to settle, and the batches refused around it. */
function typing() {
  return [
    submit((s) => s.pmVersion, [insert('pm-typed', 'Typed in the editor.')]),
    latest(),
    // The newest snapshot is still the API write's: typing is snapshotted once it settles.
    snapshot(),
    steps(2),
    // A batch built on the version before the typing gets the typing back, to rebase on.
    submit((s) => s.pmVersion, [insert('pm-stale', 'Built on an old version.')]),
    submit(() => 0, [insert('pm-zero', 'Before the first snapshot.')]),
    submit(() => 1.5, [insert('pm-half', 'Half a version.')]),
    submit(() => -1, [insert('pm-negative', 'A negative version.')]),
    submit(() => 99, [insert('pm-future', 'A version from the future.')]),
    submit((s) => s.pmVersion + 1, [JSON.stringify({ stepType: 'replace', from: 9999, to: 9999 })]),
    submit((s) => s.pmVersion + 1, ['not json']),
    submit((s) => s.pmVersion + 1, [], 4242),
    upload((s) => s.pmVersion + 1, other),
    upload((s) => s.pmVersion + 1, broken),
    upload(() => 99, other),
  ];
}

/** Another member's typing records the first person's, then an API write records theirs. */
function another() {
  return [
    by('pmem', submit((s) => s.pmVersion + 1, [insert('pm-other', 'Typed by another member.')], 7)),
    q('docs:revisions', (s) => ({ docId: s.pmPage })),
    by('pmem', latest()),
    step('action', 'docs:write', (s) => ({
      docId: s.pmPage,
      blocks: [{ id: 'pm-end', type: 'paragraph', content: text('Appended by the API.') }],
      mode: 'append',
    })),
    q('docs:get', (s) => ({ docId: s.pmPage })),
    q('docs:revisions', (s) => ({ docId: s.pmPage })),
    latest(),
    snapshot(undefined, 'pmSnap'),
    snapshot((s) => ({ version: s.pmSnap.version })),
    // The live page itself is accepted and stores nothing.
    upload((s) => s.pmSnap.version, (s) => s.pmSnap.content),
    upload((s) => s.pmSnap.version - 1, (s) => s.pmSnap.content),
    steps(2),
    latest(),
  ];
}

/** Someone in no workspace reaches none of it, and an id of no page names no doc. */
function others() {
  return [
    signIn('pout'),
    by('pout', snapshot()),
    by('pout', latest()),
    by('pout', steps(2)),
    by('pout', submit(() => 2, [insert('pm-out', 'An outsider cannot type.')])),
    by('pout', upload(() => 2, other)),
    q('prosemirror:getSnapshot', () => ({ id: NO_DOC })),
    q('prosemirror:latestVersion', () => ({ id: NO_DOC })),
    q('prosemirror:getSteps', () => ({ id: NO_DOC, version: 1 })),
    m('prosemirror:submitSteps', () => ({ id: NO_DOC, version: 1, clientId: 'editor', steps: [] })),
    m('prosemirror:submitSnapshot', () => ({ id: NO_DOC, version: 1, content: '{}' })),
    q('prosemirror:getSnapshot', () => ({ id: 'not an id' })),
  ];
}

export default [...setup(), ...loading(), ...typing(), ...another(), ...others()];
