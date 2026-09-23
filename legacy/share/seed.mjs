#!/usr/bin/env node
/* Atlas sharing — put one realistic share of each kind on a running server, so
 * the viewer can be looked at rather than imagined.
 *
 *   node share/dev-server.mjs          (in one terminal)
 *   node share/seed.mjs                (in another)
 *
 * It prints three links. `node share/seed.mjs <endpoint> <ownerKey>` points it
 * somewhere else. The board payload below is hand-written to match exactly what
 * app/web/app.js emits — same class names, same structure, same theme variables
 * — so what the viewer shows here is what it will show for a real board.
 */

import zlib from 'node:zlib';
const [argEndpoint, argKey] = process.argv.slice(2);
const ENDPOINT = (argEndpoint || process.env.ATLAS_ENDPOINT || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const KEY = argKey || process.env.ATLAS_OWNER_KEY || 'dev-owner-key';

async function call(action, body, withKey = true) {
  const headers = { 'content-type': 'application/json' };
  if (withKey) headers['x-atlas-owner'] = KEY;
  const res = await fetch(ENDPOINT, { method: 'POST', headers, body: JSON.stringify({ action, ...body }) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${action}: ${res.status} ${JSON.stringify(data)}`);
  return data;
}

// ---------------------------------------------------------------- the theme
//
// What Themes.apply() pushes onto :root for the 'paper' theme, written out as a
// stylesheet. This is exactly the shape the app must publish as payload.css.

const PAPER_CSS = `:root{
  --canvas:#EFE9DC; --canvas-dot:#CFC3A9;
  --paper:#FFFCF4; --paper-2:#F4EDDC;
  --line:#CDC0A6; --ink:#1E1A13; --ink-2:#57503F; --ink-3:#8A8168;
  --accent:#A8442A; --accent-soft:rgba(168,68,42,.14); --danger:#9A2E1B;
  --panel:rgba(255,252,244,.93); --panel-line:rgba(30,26,19,.14);
  --fill-white:#FFFCF4; --fill-paper:#F1E8D4; --fill-butter:#FBE39B;
  --fill-sky:#CFDDF0; --fill-sage:#CFE0C4; --fill-blush:#F2CFC4; --fill-ink:#26221A;
  --r-card:10px; --r-ctrl:8px; --card-pad:26px; --border:1.5px; --gap:30px;
  --grain:0.07; --arrow-w:2; --arrow-dim:0.55; --arrow-live:1;
  --t-fast:130ms; --t-base:250ms; --ease:cubic-bezier(.18,.9,.28,1);
}`;

const SERIF = "ui-serif, 'New York', Georgia, serif";
const HAND = "'Bradley Hand', Noteworthy, cursive";
const MONO = "ui-monospace, 'SF Mono', Menlo, monospace";

const type = (fam, size, weight, extra = '') =>
  `font-family:${fam};font-size:${size}px;font-weight:${weight};text-align:left;` +
  `line-height:${size >= 26 ? 1.16 : 1.5};letter-spacing:${size >= 26 ? '-.015em' : '0'};${extra}`;

function card(id, x, y, w, opts, inner) {
  const cls = ['card', opts.bg !== false ? 'bg' : '', opts.bd ? 'bd' : '', opts.dark ? 'dark' : '',
    opts.bare ? 'bare' : ''].filter(Boolean).join(' ');
  const style = [
    `left:${x}px`, `top:${y}px`,
    opts.tilt ? `transform:rotate(${opts.tilt}deg)` : '',
    `--fill:var(--fill-${opts.fill || 'white'})`,
    `--stroke:${opts.dark ? 'rgba(255,255,255,.16)' : 'var(--line)'}`,
    `width:${w}px`,
  ].filter(Boolean).join(';');
  return `<div id="${id}" class="${cls}" data-c="${id}" style="${style}">${inner}</div>`;
}

const BOARD_HTML = [
  card('c_intro', 60, 60, 420, { fill: 'white', bd: true, tilt: -0.38 },
    `<div class="cmp title tone-ink" data-k="k1" style="${type(HAND, 42, 700)}"><span>Atlas, in one board</span></div>
     <div class="cmp text tone-soft" data-k="k2" style="${type(SERIF, 17, 400)}"><span>An infinite canvas, notes that are just Markdown files, and a workspace log every agent can write to. Everything is a file on disk.</span></div>`),

  card('c_pillars', 560, 74, 360, { fill: 'butter', bd: true, tilt: 0.52 },
    `<div class="cmp headline tone-ink" data-k="k3" style="${type(HAND, 26, 700)}"><span>Three pillars</span></div>
     <div class="cmp bullets tone-ink" data-k="k4" style="${type(SERIF, 17, 400)}"><ul>
       <li><span>Files are the truth</span></li>
       <li><span>One applier per kind of data</span></li>
       <li><span>Zero dependencies, vanilla JS</span></li>
     </ul></div>`),

  card('c_ship', 60, 330, 420, { fill: 'sage', bd: true, tilt: 0.24 },
    `<div class="cmp headline tone-ink" data-k="k5" style="${type(HAND, 26, 700)}"><span>Before it ships</span></div>
     <div class="cmp checklist tone-ink" data-k="k6" style="${type(SERIF, 17, 400)}"><ul>
       <li class="ticked"><button class="tick" role="checkbox" aria-checked="true">✓</button><span>Share links</span></li>
       <li class="ticked"><button class="tick" role="checkbox" aria-checked="true">✓</button><span>The viewer</span></li>
       <li><button class="tick" role="checkbox" aria-checked="false"></button><span>Phone owner mode</span></li>
       <li><button class="tick" role="checkbox" aria-checked="false"></button><span>A pass over the empty states</span></li>
     </ul></div>`),

  card('c_quote', 560, 330, 360, { bg: false, bare: true, tilt: -0.6 },
    `<div class="cmp quote tone-soft" data-k="k7" style="${type(SERIF, 19, 400)}"><span>Open the app, do the thing in one step, leave.</span></div>`),

  card('c_code', 560, 470, 360, { fill: 'ink', dark: true, bd: true, tilt: 0.3 },
    `<div class="cmp headline tone-ink" data-k="k8" style="${type(HAND, 26, 700)}"><span>The whole protocol</span></div>
     <div class="cmp code tone-ink" data-k="k9" style="${type(MONO, 13.5, 400)}"><span>POST {endpoint}
{ "action": "get", "token": "…" }</span></div>`),

  card('c_shot', 60, 600, 420, { fill: 'paper', bd: true, tilt: -0.2 },
    `<div class="cmp headline tone-ink" data-k="k10" style="${type(HAND, 26, 700)}"><span>A screenshot</span></div>
     <div class="cmp image" data-k="k11"><img data-media="6f1b9c2d4a7e3058.png"></div>
     <div class="cmp text tone-soft" data-k="k12" style="${type(SERIF, 17, 400)}"><span>Media travels with the share and is served from the bucket.</span></div>`),

  card('c_link', 60, 1000, 420, { bg: false, bare: true },
    `<div class="cmp link" data-k="k13" data-openurl="https://example.com/atlas">
       <div class="fav"></div>
       <div class="linkbody"><b>The Atlas spec</b><em>Everything this board is an argument about</em><span>example.com</span></div>
     </div>`),

  `<svg id="wires">
     <g class="lane rest">
       <path d="M 480 150 L 520 150 L 520 180 L 560 180" class="wire"/>
       <polygon points="560,180 551,175.5 551,184.5" class="wirehead"/>
       <path d="M 270 210 L 270 270 L 270 330" class="wire"/>
       <polygon points="270,330 265.5,321 274.5,321" class="wirehead"/>
       <path d="M 740 250 L 740 290 L 740 330" class="wire"/>
       <polygon points="740,330 735.5,321 744.5,321" class="wirehead"/>
       <text class="wirelabel" x="290" y="264">then</text>
     </g>
     <g class="lane live"></g>
   </svg>`,
].join('\n');

const BOARD_CARDS = [
  { id: 'c_intro', x: 60, y: 60, w: 420, h: 188 },
  { id: 'c_pillars', x: 560, y: 74, w: 360, h: 180 },
  { id: 'c_ship', x: 60, y: 330, w: 420, h: 210 },
  { id: 'c_quote', x: 560, y: 330, w: 360, h: 69 },
  { id: 'c_code', x: 560, y: 470, w: 360, h: 158 },
  { id: 'c_shot', x: 60, y: 600, w: 420, h: 363 },
  { id: 'c_link', x: 60, y: 1000, w: 420, h: 97 },
];

/* A real 160×90 PNG, written here rather than pasted as a wall of base64: the
   image card needs a file the browser will actually decode, and four lines of
   zlib beat sixty lines of noise. */
function gradientPng(W = 160, H = 90) {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  let p = 0;
  for (let y = 0; y < H; y++) {
    raw[p++] = 0;                                   // no per-scanline filter
    for (let x = 0; x < W; x++) {
      const t = (x / W) * 0.7 + (y / H) * 0.3;
      raw[p++] = Math.round(46 + (214 - 46) * t);
      raw[p++] = Math.round(58 + (196 - 58) * t);
      raw[p++] = Math.round(90 + (160 - 90) * t);
    }
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = b => {
    let c = 0xFFFFFFFF;
    for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const cr = Buffer.alloc(4); cr.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, cr]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 2;  // 8-bit truecolour
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const SHOT_PNG = gradientPng();

const NOTE_MD = `# Sharing, and why it is the only server

Atlas keeps everything on disk. That is the whole design, and it is why this
addendum reverses two of the original non-goals rather than quietly widening
them.

## What a share link actually is

A share link is an unguessable token and nothing else. There is no account, no
sign-in, no cookie. Whoever has the link can read the thing and say something
about it; whoever does not, cannot.

- The token is 192 bits from \`crypto.getRandomValues\`
- A token that does not resolve gets the same 404 as one that never existed
- Stop sharing and the row, the comments and the media all go

> The bar for every screen: open the app, do the thing in one step, leave.

### Board payloads

The app renders a board to static HTML at publish time, so the viewer never
re-implements layout:

\`\`\`js
{ html, css, width, height, cards: [{ id, x, y, w, h }], media: [] }
\`\`\`

The viewer puts that HTML in an iframe with **no** \`allow-scripts\`, scrubs it
first anyway, and does pan and zoom from outside.

1. Render
2. Publish
3. Upload only the media the server says it is missing

---

![The share panel](media/6f1b9c2d4a7e3058.png)

Read the [contract](https://example.com/workspace) for the rest, or mail
[Rohit](mailto:rohit@example.com).

- [x] Backend
- [x] Viewer
- [ ] A long look at it on a phone
`;

// ---------------------------------------------------------------- go

const PROJECT_ID = 'p_seed_atlas';
const now = Date.now();
const day = n => new Date(now + n * 86400000).toISOString().slice(0, 10);
let n = 0;
const ev = (ev_, fields) => ({ eid: `seed-${PROJECT_ID}-${++n}`, t: now - (40 - n) * 60000, by: 'me', ev: ev_, ...fields });

const EVENTS = [
  ev('project.put', { id: PROJECT_ID, patch: { name: 'Atlas 1.0', status: 'active', notes: 'Ship the workspace, then the share links.' } }),

  ev('task.put', { id: 't_seed_1', patch: { title: 'Wire the share panel into the board toolbar', projectId: PROJECT_ID, status: 'doing', assignee: 'me', due: day(1), priority: 2 } }),
  ev('task.put', { id: 't_seed_2', patch: { title: 'Design pass on the comment threads', projectId: PROJECT_ID, status: 'todo', assignee: '@Priya', due: day(-2) } }),
  ev('task.put', { id: 't_seed_3', patch: { title: 'Write the markdown renderer tests', projectId: PROJECT_ID, status: 'todo', assignee: '@Priya', due: day(3) } }),
  ev('task.put', { id: 't_seed_4', patch: { title: 'Decide what a widget looks like when shared', projectId: PROJECT_ID, status: 'blocked', assignee: '@Sam', notes: 'Placeholder for now.' } }),
  ev('task.put', { id: 't_seed_5', patch: { title: 'Schema and RLS', projectId: PROJECT_ID, status: 'done', assignee: 'me' } }),
  ev('task.put', { id: 't_seed_6', patch: { title: 'Rate limiting', projectId: PROJECT_ID, status: 'done', assignee: 'claude-code' } }),
  ev('task.put', { id: 't_seed_7', patch: { title: 'Owner mode on the phone', projectId: PROJECT_ID, status: 'todo', assignee: 'me', due: day(6) } }),

  ev('msg.put', { id: 'm_seed_1', patch: { channel: PROJECT_ID, by: 'me', text: 'Publishing works end to end now. The viewer is at ?s=<token>; owner mode is at ?me.', kind: 'status', created: now - 34 * 60000 } }),
  ev('msg.put', { id: 'm_seed_2', by: 'claude-code', patch: { channel: PROJECT_ID, by: 'claude-code', text: 'Schema is in and RLS is on with no policies. Nothing is reachable except through the function.', kind: 'result', created: now - 30 * 60000 } }),
  ev('msg.put', { id: 'm_seed_3', by: '@Priya', patch: { channel: PROJECT_ID, by: '@Priya', text: 'The comment pins look good but they collide on small cards — should they stack outside the card instead?', kind: 'question', needsReply: true, created: now - 22 * 60000 } }),
  ev('msg.put', { id: 'm_seed_4', patch: { channel: PROJECT_ID, by: 'me', text: 'Outside, top-right corner. I will take that one.', kind: 'note', replyTo: 'm_seed_3', created: now - 18 * 60000 } }),
  ev('msg.put', { id: 'm_seed_5', by: '@Sam', patch: { channel: PROJECT_ID, by: '@Sam', text: 'Blocked on the widget question — happy either way, just need a decision.', kind: 'question', needsReply: true, created: now - 9 * 60000 } }),

  ev('agent.ping', { agent: 'claude-code', doing: 'writing the share backend' }),
];

async function main() {
  console.log(`Seeding ${ENDPOINT}\n`);

  await call('events.push', { events: EVENTS });
  console.log(`  workspace  ${EVENTS.length} events, project ${PROJECT_ID}`);

  // ---- board
  const board = await call('publish', {
    kind: 'board',
    ref: 'Seeds/Atlas in one board.atlas',
    title: 'Atlas, in one board',
    payload: {
      html: BOARD_HTML,
      css: PAPER_CSS,
      attrs: { surface: 'dots', shadow: 'none', arrows: 'sketch', theme: 'paper' },
      width: 980, height: 1160,
      cards: BOARD_CARDS,
      media: ['6f1b9c2d4a7e3058.png'],
    },
  });
  for (const name of board.missingMedia) {
    await call('media', { token: board.token, name, mime: 'image/png', data: SHOT_PNG });
  }
  const first = await call('comment', { token: board.token, author: 'Priya', body: 'This card is the one I would lead with.', anchor: 'c_intro' }, false);
  await call('comment', { token: board.token, author: 'Sam', body: 'Agreed — and the checklist should be second.', anchor: 'c_intro', parentId: first.comment.id }, false);
  await call('reply', { token: board.token, body: 'Swapped. Take another look.', anchor: 'c_intro', parentId: first.comment.id });
  await call('comment', { token: board.token, author: 'Priya', body: 'Is the quote from the spec?', anchor: 'c_quote' }, false);
  await call('comment', { token: board.token, author: 'Sam', body: 'Lovely. Nothing else from me.' }, false);

  // ---- note
  const note = await call('publish', {
    kind: 'note',
    ref: 'Seeds/Sharing.note',
    title: 'Sharing, and why it is the only server',
    payload: { markdown: NOTE_MD, media: ['6f1b9c2d4a7e3058.png'] },
  });
  for (const name of note.missingMedia) {
    await call('media', { token: note.token, name, mime: 'image/png', data: SHOT_PNG });
  }
  await call('comment', { token: note.token, author: 'Priya', body: 'The 404 paragraph is the important one. Worth pulling up?' }, false);
  await call('reply', { token: note.token, body: 'Moving it under the first heading.' });

  // ---- project (live)
  const project = await call('publish', {
    kind: 'project', ref: PROJECT_ID, title: 'Atlas 1.0', payload: { projectId: PROJECT_ID },
  });

  const base = ENDPOINT.replace(/\/+$/, '');
  console.log('\n  board    ' + base + '/?s=' + board.token);
  console.log('  note     ' + base + '/?s=' + note.token);
  console.log('  project  ' + base + '/?s=' + project.token + '   (try it as Priya or Sam)');
  console.log('  owner    ' + base + '/?me' + '                  (key: ' + KEY + ')');
  console.log('\nThe project link is live: tick a task there and it shows up in owner mode.');
}

main().catch(e => { console.error('\n' + e.message); process.exit(1); });
