/* Atlas — notes.
 *
 * "Places to note everything." A note is a folder with a Markdown file in it, and
 * this screen is the two-pane place you live in: every note on the left, the one
 * you are writing on the right. There is no save button, no edit mode and no
 * preview. You open it, you type, you leave.
 *
 * ---------------------------------------------------------------- architecture
 *
 * Two halves, and the seam between them is the point.
 *
 * The TOP half is pure: `fromMarkdown(text) -> Block[]` and `toMarkdown(blocks)
 * -> text`. No DOM, no globals, no Store. It is the whole §1.2 subset and it is
 * where the promise "an agent's file survives being opened" is kept. The file
 * stops at `typeof document === 'undefined'`, so node can require() it and test
 * the pair on its own.
 *
 * The BOTTOM half is the editor: ONE contenteditable host whose direct children
 * are the blocks. The alternative — a contenteditable per block — was rejected:
 * you cannot select across blocks, so ⌘A, copy-three-paragraphs and Copy as
 * Markdown all break, and WebKit keeps one undo stack per editing host, so undo
 * would fragment into forty little stacks. One host gives all of that for free.
 * The cost is that WebKit does its own thing on Enter and Backspace, which is
 * why every structural edit is intercepted on `beforeinput` and performed by
 * hand. Nothing here calls execCommand.
 *
 * ---------------------------------------------------------------- the model
 *
 * Every block element carries `_m`, the model it was rendered from, including
 * `raw` — the exact source lines it was parsed from. A block is re-read from the
 * DOM only when a MutationObserver has seen it change; otherwise `raw` is
 * written straight back out. So a note an agent wrote with `1)` numbering, four
 * space indents and a trailing blank line inside a fence comes back byte for
 * byte after you fix a typo in the title, and a 5,000 line note serialises in
 * the time it takes to read the one paragraph you touched.
 *
 * Inline text is kept as Markdown *source* in the model (`**bold**`, not a tree)
 * and rendered to a fixed tag vocabulary. Read-back is the exact inverse, so
 * anything the renderer did not recognise — a table, an HTML tag, a footnote —
 * is escaped text on screen and identical text in the file.
 */

(function () {
'use strict';

// ================================================================== pure half
//
// Everything down to the `typeof document` guard is a pure function of its
// arguments. No DOM, no window, no Store.

const esc = t => String(t == null ? '' : t)
  .replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));

/* A block. `raw` is the lines it was parsed from and is dropped the moment the
   block is edited; `gap` is the blank lines that came before it. It is NOT
   called `src`: an image block has a `src` of its own, and one field meaning
   two things is how an image quietly loses its file.

     { t:'h',     level:1|2|3, text }
     { t:'p',     text }                       text may hold soft breaks
     { t:'quote', text }
     { t:'li',    kind:'bullet'|'number'|'check', checked?, indent:0|1, num?, text }
     { t:'code',  lang, text, closed }
     { t:'hr' }
     { t:'img',   alt, src }

   There is no 'unknown' block on purpose: anything the patterns below do not
   claim is a paragraph, and a paragraph's text is stored verbatim. A Markdown
   table is three lines of paragraph, shown as the characters the writer typed
   and written back as the characters the writer typed. */

const RE = {
  fence:  /^(`{3,})(.*)$/,
  head:   /^(#{1,3}) (.*)$/,
  hr:     /^(?:-{3,}|\*{3,}|_{3,})$/,
  quote:  /^>[ ]?(.*)$/,
  check:  /^([ \t]*)[-*+] \[([ xX])\][ ]?(.*)$/,
  bullet: /^([ \t]*)[-*+] (.*)$/,
  number: /^([ \t]*)(\d{1,9})[.)] (.*)$/,
  image:  /^!\[([^\]]*)\]\(([^()\s]*)\)$/,
};

/** Two levels is enough, and two spaces is what a hand-written list uses. */
function indentOf(ws) {
  const n = String(ws || '').replace(/\t/g, '  ').length;
  return n >= 2 ? 1 : 0;
}

/** Does this line begin a block other than a paragraph? */
function startsBlock(l) {
  return RE.fence.test(l) || RE.head.test(l) || RE.hr.test(l) || RE.image.test(l)
      || RE.quote.test(l) || RE.check.test(l) || RE.bullet.test(l) || RE.number.test(l);
}

/** Markdown (the §1.2 subset, plus whatever else is in the file) -> blocks. */
function fromMarkdown(md) {
  const lines = String(md == null ? '' : md).replace(/\r\n?/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const out = [];
  let i = 0, gap = 0;
  const push = (b, lines) => { b.gap = gap; b.raw = lines; out.push(b); gap = 0; };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { gap++; i++; continue; }
    let m;

    /* A fence first, because everything inside one is literal. An unclosed
       fence stays unclosed: it is what the writer left on disk, and closing it
       for them would change a file they did not ask us to change. */
    if ((m = RE.fence.exec(line))) {
      const ticks = m[1].length, lang = m[2].trim();
      const src = [line], body = [];
      const closer = new RegExp('^`{' + ticks + ',}[ \t]*$');
      let closed = false;
      i++;
      while (i < lines.length) {
        const l = lines[i]; src.push(l); i++;
        if (closer.test(l)) { closed = true; break; }
        body.push(l);
      }
      push({ t: 'code', lang, text: body.join('\n'), closed }, src);
      continue;
    }

    if ((m = RE.head.exec(line)))  { push({ t: 'h', level: m[1].length, text: m[2] }, [line]); i++; continue; }
    if (RE.hr.test(line))          { push({ t: 'hr' }, [line]); i++; continue; }
    if ((m = RE.image.exec(line))) { push({ t: 'img', alt: m[1], src: m[2] }, [line]); i++; continue; }

    if (RE.quote.test(line)) {
      const src = [], body = [];
      while (i < lines.length && (m = RE.quote.exec(lines[i]))) { src.push(lines[i]); body.push(m[1]); i++; }
      push({ t: 'quote', text: body.join('\n') }, src);
      continue;
    }

    if ((m = RE.check.exec(line))) {
      push({ t: 'li', kind: 'check', checked: m[2] !== ' ', indent: indentOf(m[1]), text: m[3] }, [line]); i++; continue;
    }
    if ((m = RE.bullet.exec(line))) {
      push({ t: 'li', kind: 'bullet', indent: indentOf(m[1]), text: m[2] }, [line]); i++; continue;
    }
    if ((m = RE.number.exec(line))) {
      push({ t: 'li', kind: 'number', indent: indentOf(m[1]), num: +m[2], text: m[3] }, [line]); i++; continue;
    }

    // Anything else is a paragraph, and runs until a blank line or a real block.
    const src = [];
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) { src.push(lines[i]); i++; }
    push({ t: 'p', text: src.join('\n') }, src.slice());
  }
  return out;
}

/* Numbering is decided by position, not by what the writer typed, so that
   reordering a list renumbers it. A run keeps the number it started on: a list
   that begins at 3 still begins at 3. */
function numbering(list) {
  const out = new Array(list.length).fill(0);
  const count = [0, 0];
  for (let j = 0; j < list.length; j++) {
    const b = list[j];
    if (!b || b.t !== 'li') { count[0] = count[1] = 0; continue; }
    const lvl = Math.min(1, b.indent || 0);
    if (lvl === 0) count[1] = 0;
    if (b.kind === 'number') out[j] = count[lvl] = count[lvl] ? count[lvl] + 1 : (b.num || 1);
    else count[lvl] = 0;
  }
  return out;
}

const MARK = { bullet: '- ', number: '', check: '' };

/** One block, rendered canonically. `nums` comes from numbering(). */
function renderBlock(b, n) {
  switch (b.t) {
    case 'h':
      return ['#'.repeat(Math.min(3, Math.max(1, b.level || 1))) + ' ' + String(b.text || '').replace(/\n/g, ' ')];
    case 'quote':
      return String(b.text || '').split('\n').map(l => (l ? '> ' + l : '>'));
    case 'code': {
      const body = b.text === '' || b.text == null ? [] : String(b.text).split('\n');
      // The fence has to be longer than any run of backticks it must contain,
      // or a code block holding a code block would close itself early.
      let n = 3;
      for (const l of body) { const m = /^(`+)/.exec(l); if (m && m[1].length >= n) n = m[1].length + 1; }
      const tick = '`'.repeat(n);
      return [tick + (b.lang ? b.lang : '')].concat(body, b.closed === false ? [] : [tick]);
    }
    case 'hr':  return ['---'];
    case 'img': return ['![' + String(b.alt || '') + '](' + String(b.src || '') + ')'];
    case 'li': {
      const pad = '    '.repeat(Math.min(1, b.indent || 0));
      const lead = b.kind === 'number' ? (n || 1) + '. '
                 : b.kind === 'check'  ? '- [' + (b.checked ? 'x' : ' ') + '] '
                 : MARK.bullet;
      return [pad + lead + String(b.text || '').replace(/\n/g, ' ')];
    }
    default:
      return String(b.text == null ? '' : b.text).split('\n');
  }
}

/* Blank lines between two blocks when the source did not say. Items of one
   list sit together; a bullet list that runs straight into a numbered one is
   two lists, and gets the blank line that says so. */
function defaultGap(prev, b) {
  return prev && b && prev.t === 'li' && b.t === 'li' && prev.kind === b.kind ? 0 : 1;
}

/** Blocks -> Markdown. A block that still carries `raw` is written back exactly. */
function toMarkdown(blocks) {
  const list = Array.isArray(blocks) ? blocks.filter(Boolean) : [];
  const nums = numbering(list);
  const out = [];
  let prev = null;
  for (let j = 0; j < list.length; j++) {
    const b = list[j];
    const lines = b.raw ? b.raw.slice() : renderBlock(b, nums[j]);
    if (out.length) {
      let g = b.gap == null ? defaultGap(prev, b) : b.gap;
      /* A gap of none is only true if the next block can stand on its own line.
         Two paragraphs written back to back are one paragraph when they are
         read again, and two quotes are one quote — so a zero here, whether it
         came from a parse or from a paste, is corrected rather than obeyed.
         The serialiser has to be safe for any model, not only its own. */
      if (!g && (!startsBlock(lines[0]) || (prev && prev.t === 'quote' && b.t === 'quote'))) g = 1;
      for (let k = 0; k < g; k++) out.push('');
    }
    for (let k = 0; k < lines.length; k++) out.push(lines[k]);
    prev = b;
  }
  return out.length ? out.join('\n') + '\n' : '';
}

/** Blocks with every trace of their source dropped — what an all-new note is. */
function canon(blocks) {
  return (blocks || []).map(b => {
    const c = {};
    for (const k in b) if (k !== 'raw' && k !== 'gap') c[k] = b[k];
    return c;
  });
}

// ---------------------------------------------------------------- inline
//
// `**bold**`, `*italic*`, `` `code` ``, `[text](url)`, `![alt](src)` — and
// nothing else, ever. A hand-written scanner rather than a pile of regexes,
// because the interesting cases are all about what must NOT match: a lone `*`
// between numbers, an unclosed backtick, a URL with brackets in it.

/** `[text](url)` starting at `at`, with balanced brackets both sides. */
function linkAt(s, at) {
  let d = 1, i = at + 1;
  while (i < s.length && d) {
    const c = s[i];
    if (c === '\n') return null;
    if (c === '[') d++; else if (c === ']') d--;
    if (d) i++;
  }
  if (d) return null;
  const close = i;
  if (s[close + 1] !== '(') return null;
  d = 1; let j = close + 2;
  while (j < s.length && d) {
    const c = s[j];
    if (c === '\n') return null;
    if (c === '(') d++; else if (c === ')') d--;
    if (d) j++;
  }
  if (d) return null;
  return { text: s.slice(at + 1, close), url: s.slice(close + 2, j), end: j + 1 };
}

function closerFor(s, from, two) {
  for (let k = from; k < s.length; k++) {
    if (s[k] !== '*') continue;
    if (two) { if (s[k + 1] === '*') return k; continue; }
    if (!/\s/.test(s[k - 1])) return k;
  }
  return -1;
}

/** Inline Markdown -> the fixed tag vocabulary. `res` resolves an image src. */
function inlineHTML(md, res) {
  const s = String(md == null ? '' : md);
  const resolve = res || (x => x);
  let out = '', buf = '', i = 0;
  const flush = () => { if (buf) { out += esc(buf); buf = ''; } };

  while (i < s.length) {
    const c = s[i];

    if (c === '`') {
      let n = 0; while (s[i + n] === '`') n++;
      const run = '`'.repeat(n);
      let at = i + n;
      for (;;) {
        at = s.indexOf(run, at);
        if (at < 0) break;
        if (s[at + n] === '`') { at += n; while (s[at] === '`') at++; continue; }
        break;
      }
      if (at > 0) {
        let inner = s.slice(i + n, at);
        if (inner.length > 1 && inner[0] === ' ' && inner[inner.length - 1] === ' ') inner = inner.slice(1, -1);
        flush(); out += '<code>' + esc(inner) + '</code>'; i = at + n; continue;
      }
      buf += c; i++; continue;
    }

    if (c === '!' && s[i + 1] === '[') {
      const m = linkAt(s, i + 1);
      if (m) {
        const url = m.url.trim(), shown = resolve(url);
        flush();
        out += '<img class="nimg" data-alt="' + esc(m.text) + '" data-src="' + esc(url) + '"' +
               (shown ? ' src="' + esc(shown) + '"' : '') + ' alt="' + esc(m.text) + '">';
        i = m.end; continue;
      }
      buf += c; i++; continue;
    }

    if (c === '[') {
      const m = linkAt(s, i);
      if (m) {
        const url = m.url.trim();
        // An href only for schemes the shell will actually open. Anything else
        // keeps its text and its data-href and simply is not a live link, so a
        // note an agent wrote cannot smuggle javascript: into the document.
        const safe = /^(?:https?:\/\/|mailto:)/i.test(url) ? url : '';
        flush();
        out += '<a class="nlink" data-href="' + esc(url) + '"' +
               (safe ? ' href="' + esc(safe) + '"' : '') + '>' + inlineHTML(m.text, resolve) + '</a>';
        i = m.end; continue;
      }
      buf += c; i++; continue;
    }

    if (c === '*') {
      if (s[i + 1] === '*') {
        const close = closerFor(s, i + 2, true);
        if (close > i + 2) {
          flush(); out += '<strong>' + inlineHTML(s.slice(i + 2, close), resolve) + '</strong>';
          i = close + 2; continue;
        }
      } else if (!/\s/.test(s[i + 1] || ' ')) {
        const close = closerFor(s, i + 1, false);
        if (close > i + 1) {
          flush(); out += '<em>' + inlineHTML(s.slice(i + 1, close), resolve) + '</em>';
          i = close + 1; continue;
        }
      }
      buf += c; i++; continue;
    }

    buf += c; i++;
  }
  flush();
  return out;
}

const attrOf = (n, k) => (n.getAttribute ? n.getAttribute(k) : null);

/** Enough backticks to hold this code span, whatever is inside it. */
function tickFence(t) {
  let run = 0, max = 0;
  for (let i = 0; i < t.length; i++) { if (t[i] === '`') { run++; if (run > max) max = run; } else run = 0; }
  return '`'.repeat(max + 1);
}

/* The exact inverse of inlineHTML, over anything node-shaped: it touches only
   nodeType, nodeName, childNodes, nodeValue and getAttribute, so node can hand
   it plain objects and test the round trip without a DOM. Tags it does not know
   are transparent — WebKit leaves the odd <span> behind and a note is not the
   place to find out about it. */
function inlineFrom(node) {
  let out = '';
  const kids = (node && node.childNodes) || [];
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    if (!n) continue;
    if (n.nodeType === 3) {
      out += String(n.nodeValue == null ? (n.data || '') : n.nodeValue).replace(/ /g, ' ');
      continue;
    }
    if (n.nodeType !== 1) continue;
    if (attrOf(n, 'data-skip') != null) continue;
    const tag = String(n.nodeName || '').toLowerCase();
    if (tag === 'br') { out += '\n'; continue; }
    if (tag === 'img') {
      out += '![' + (attrOf(n, 'data-alt') || attrOf(n, 'alt') || '') + '](' +
             (attrOf(n, 'data-src') || attrOf(n, 'src') || '') + ')';
      continue;
    }
    if (tag === 'hr') { continue; }
    const inner = inlineFrom(n);
    if (tag === 'strong' || tag === 'b')      out += inner ? '**' + inner + '**' : '';
    else if (tag === 'em' || tag === 'i')     out += inner ? '*' + inner + '*' : '';
    else if (tag === 'code') {
      if (inner) {
        const f = tickFence(inner);
        const pad = inner[0] === '`' || inner[inner.length - 1] === '`' ? ' ' : '';
        out += f + pad + inner + pad + f;
      }
    }
    else if (tag === 'a') out += '[' + inner + '](' + (attrOf(n, 'data-href') || attrOf(n, 'href') || '') + ')';
    else out += inner;
  }
  return out;
}

/** Same walk, but nothing is markup: what a code block contains. */
function plainFrom(node) {
  let out = '';
  const kids = (node && node.childNodes) || [];
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    if (!n) continue;
    if (n.nodeType === 3) { out += String(n.nodeValue == null ? (n.data || '') : n.nodeValue); continue; }
    if (n.nodeType !== 1) continue;
    if (attrOf(n, 'data-skip') != null) continue;
    if (String(n.nodeName).toLowerCase() === 'br') { out += '\n'; continue; }
    out += plainFrom(n);
  }
  return out.replace(/ /g, ' ');
}

/** Words, the way a person counts them. */
function wordCount(md) {
  const t = String(md || '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*`_~-]/g, ' ');
  const m = t.match(/[^\s]+/g);
  return m ? m.length : 0;
}

/* The first line worth showing in a list. A note whose first line is its own
   title — which is most of them, because that is how notes get written — would
   otherwise show its name twice, so the heading that repeats the name is
   skipped and the line under it is the preview. */
function previewOf(md, name) {
  const blocks = fromMarkdown(md);
  const title = String(name || '').trim().toLowerCase();
  for (const b of blocks) {
    if (b.t === 'hr' || b.t === 'img') continue;
    const t = String(b.text || '').split('\n')[0].trim();
    if (!t) continue;
    const clean = t.replace(/[*`]/g, '').replace(/^#+\s*/, '').trim();
    if (b.t === 'h' && title && clean.toLowerCase() === title) continue;
    if (clean) return clean.slice(0, 160);
  }
  return '';
}

const PURE = { fromMarkdown, toMarkdown, canon, inlineHTML, inlineFrom, plainFrom,
               renderBlock, numbering, wordCount, previewOf, esc };

if (typeof module !== 'undefined' && module.exports) module.exports = PURE;
if (typeof window !== 'undefined') window.Notes = Object.assign(window.Notes || {}, PURE);

// The rest is the editor, and needs a document.
if (typeof document === 'undefined' || typeof UI === 'undefined') return;

// ================================================================== the editor

const SAVE_MS = 400;
const GUARD_MS = 2000;          // "someone is in there" window for a disk change

/* The caret as a character offset, so it survives the element being rebuilt.
   The same trick app.js uses on card text, for the same reason. */
function caretOffset(el) {
  const sel = getSelection();
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!el.contains(r.startContainer)) return null;
  const pre = r.cloneRange();
  pre.selectNodeContents(el);
  pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}

function putCaret(el, offset) {
  const p = pointIn(el, offset);
  const r = document.createRange();
  if (p) r.setStart(p.node, p.at);
  else { r.selectNodeContents(el); r.collapse(false); }
  r.collapse(true);
  const sel = getSelection();
  sel.removeAllRanges(); sel.addRange(r);
  return r;
}

/* The (node, offset) `n` characters into a block.
 *
 * Empty text nodes are skipped, and that is not a tidiness question. WebKit and
 * Chromium both leave a zero-length text node behind after extractContents, and
 * one of those sitting at the front of a paragraph matches offset 0 — so the
 * caret would land beside the <em> the writer is standing in rather than inside
 * it, and a second ⌘I would nest another one instead of taking it off. */
function pointIn(el, n, inner) {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let seen = 0, last = null;
  while (walk.nextNode()) {
    const node = walk.currentNode;
    if (node.parentNode && node.parentNode.closest && node.parentNode.closest('[data-skip]')) continue;
    const len = node.nodeValue.length;
    if (!len) continue;
    /* `inner` asks a different question. An offset on a node boundary belongs
       to two nodes at once, and for a caret the end of the earlier one is
       right — it is where typing continues. For "what is the character here
       wearing?" it is wrong: offset 10 of "make this **bold**" would answer
       with the plain text before the bold rather than the bold itself. */
    if (inner ? seen + len > n : seen + len >= n) return { node, at: Math.max(0, n - seen) };
    seen += len;
    last = node;
  }
  return last ? { node: last, at: last.nodeValue.length } : null;
}

/** How many characters into `el` a (node, offset) point is. */
function offsetIn(el, node, off) {
  const r = document.createRange();
  r.selectNodeContents(el);
  try { r.setEnd(node, off); } catch { return 0; }
  return r.toString().length;
}

/** Select characters a..b of a block. */
function selectIn(el, a, b) {
  const p = pointIn(el, a), q = pointIn(el, b);
  if (!p || !q) return null;
  const r = document.createRange();
  r.setStart(p.node, p.at); r.setEnd(q.node, q.at);
  const sel = getSelection();
  sel.removeAllRanges(); sel.addRange(r);
  return r;
}

/** How long the text in this block is, ignoring the furniture. */
function blockLen(el) {
  const r = document.createRange();
  r.selectNodeContents(el);
  return r.toString().length;
}

/** A note's media, over the same private scheme boards use. */
function mediaSrc(notePath, src) {
  const s = String(src || '');
  if (!s) return '';
  if (/^(?:https?:|data:|atlas-media:)/i.test(s)) return s;
  const root = window.__atlasRoot;
  if (!root || !notePath) return '';
  const rel = notePath.indexOf(root) === 0 ? notePath.slice(root.length).replace(/^\/+/, '') : null;
  return rel ? 'atlas-media:///' + encodeURI(rel + '/' + s) : '';
}

// ---------------------------------------------------------------- block DOM

const TAG = { h1: 'h1', h2: 'h2', h3: 'h3', p: 'p', quote: 'blockquote', code: 'pre' };

/** One block element from one model. */
function blockEl(b, resolve) {
  const t = b.t === 'h' ? 'h' + Math.min(3, Math.max(1, b.level || 1)) : b.t;
  let el;

  if (t === 'hr') {
    el = document.createElement('div');
    el.contentEditable = 'false';
    el.innerHTML = '<hr>';
  } else if (t === 'img') {
    el = document.createElement('figure');
    el.contentEditable = 'false';
    el.dataset.alt = b.alt || '';
    el.dataset.src = b.src || '';
    const shown = resolve(b.src || '');
    el.innerHTML = '<img' + (shown ? ' src="' + esc(shown) + '"' : '') + ' alt="' + esc(b.alt || '') + '">' +
                   (b.alt ? '<figcaption>' + esc(b.alt) + '</figcaption>' : '');
  } else if (t === 'li') {
    el = document.createElement('div');
    el.dataset.k = b.kind || 'bullet';
    el.dataset.i = String(Math.min(1, b.indent || 0));
    if (b.kind === 'check') {
      el.dataset.c = b.checked ? '1' : '0';
      el.insertAdjacentHTML('afterbegin',
        '<span class="ck" contenteditable="false" data-skip role="checkbox" tabindex="-1"></span>');
    }
    if (b.kind === 'number') el.dataset.n = String(b.num || 1);
    el.insertAdjacentHTML('beforeend', inlineHTML(b.text, resolve) || '<br>');
  } else if (t === 'code') {
    el = document.createElement('pre');
    if (b.lang) el.dataset.lang = b.lang;
    // The trailing newline is the last line's home. It is stripped on read.
    el.appendChild(document.createTextNode(String(b.text == null ? '' : b.text) + '\n'));
  } else {
    el = document.createElement(TAG[t] || 'p');
    el.innerHTML = inlineHTML(b.text, resolve) || '<br>';
  }

  el.className = 'nb' + (t === 'li' ? ' li' : '');
  el.dataset.t = t;
  el._m = b;
  return el;
}

/** One block element back to one model. Always without `src`: it has changed. */
function readBlock(el) {
  const t = el.dataset.t;
  const gap = el._m ? el._m.gap : undefined;
  const out = { gap };
  if (t === 'hr')  { out.t = 'hr'; return out; }
  if (t === 'img') { out.t = 'img'; out.alt = el.dataset.alt || ''; out.src = el.dataset.src || ''; return out; }
  if (t === 'code') {
    out.t = 'code';
    out.lang = el.dataset.lang || '';
    out.text = plainFrom(el).replace(/\n$/, '');
    return out;
  }
  const text = inlineFrom(el).replace(/\n+$/, '');
  if (t === 'li') {
    out.t = 'li';
    out.kind = el.dataset.k || 'bullet';
    out.indent = +el.dataset.i || 0;
    if (out.kind === 'check') out.checked = el.dataset.c === '1';
    if (out.kind === 'number') out.num = +el.dataset.n || 1;
    out.text = text.replace(/\n/g, ' ');
    return out;
  }
  if (/^h[123]$/.test(t)) { out.t = 'h'; out.level = +t[1]; out.text = text.replace(/\n/g, ' '); return out; }
  if (t === 'quote') { out.t = 'quote'; out.text = text; return out; }
  out.t = 'p'; out.text = text;
  return out;
}

// ================================================================== the screen

const Screen = {
  path: null,
  name: '',
  q: '',
  folder: null,
  ed: null,
  el: null,

  lastWrittenText: '',
  /* The last few texts we saved. A watcher event for an older save can arrive
     after a newer one has started, and must not read as someone else's edit. */
  written: [],
  held: false,        // a conflict is on screen: autosave waits for Reload or Keep mine
  dirty: false,
  touched: 0,
  savedAt: 0,
  saveTimer: null,
  tickTimer: null,
  previews: new Map(),

  title(params) {
    if (params && params.path) {
      const e = UI.lib.find(params.path);
      return e ? e.name : 'Note';
    }
    return 'Notes';
  },

  // ---------------------------------------------------------------- mounting

  mount(el, params) {
    this.el = el;
    const want = (params && params.path) || UI.settings.lastNote || null;

    el.innerHTML = `
      <div class="nwrap" data-pane="${want ? 'note' : 'list'}">
        <aside class="nside">
          <div class="nsidehead">
            <input class="inp search nsearch" placeholder="Search notes…" autocomplete="off"
                   spellcheck="false" value="${UI.esc(this.q)}">
            <button class="b primary nnew" title="New note (⌘N)">＋ New note</button>
          </div>
          <div class="nfolders"></div>
          <div class="nlist rows" role="list"></div>
        </aside>
        <section class="nmain"></section>
      </div>`;

    const side = el.querySelector('.nside');
    side.querySelector('.nsearch').addEventListener('input', e => { this.q = e.target.value; this.drawList(); });
    side.querySelector('.nnew').onclick = () => this.newNote();

    this.drawList();
    if (!UI.lib.at) UI.refresh();

    if (want) this.open(want, params && params.fresh);
    else this.drawMain();

    this.onVis = () => { if (document.visibilityState === 'hidden') this.save(); };
    document.addEventListener('visibilitychange', this.onVis);
    this.tickTimer = setInterval(() => this.stat(), 20000);
  },

  unmount() {
    clearTimeout(this.saveTimer);
    clearInterval(this.tickTimer);
    document.removeEventListener('visibilitychange', this.onVis);
    this.save(false, true);
    if (this.mo) { this.mo.disconnect(); this.mo = null; }
    this.ed = null; this.el = null;
  },

  onLibrary() { if (this.el && document.body.contains(this.el)) this.drawList(); },

  /** Nothing has focus and a key was pressed. */
  keys(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    if (e.key === '/') { this.el && this.el.querySelector('.nsearch').focus(); return true; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = this.rows();
      const at = list.findIndex(n => n.path === this.path);
      const next = list[Math.max(0, Math.min(list.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) this.open(next.path);
      return true;
    }
    return false;
  },

  // ---------------------------------------------------------------- the list

  rows() {
    let list = UI.lib.search(this.q, 'note');
    if (this.folder) list = list.filter(n => (n.folder || '') === this.folder);
    return list;
  },

  drawList() {
    if (!this.el) return;
    const list = this.rows();
    const folders = UI.lib.folders.filter(f => UI.lib.notes().some(n => (n.folder || '') === f.path));

    const fel = this.el.querySelector('.nfolders');
    fel.innerHTML = folders.length ? `<div class="chips">
      <button class="chip ${!this.folder ? 'on' : ''}" data-folder="">All</button>
      ${folders.map(f => `<button class="chip ${this.folder === f.path ? 'on' : ''}"
        data-folder="${UI.esc(f.path)}">${UI.esc(f.name)}</button>`).join('')}</div>` : '';
    fel.querySelectorAll('[data-folder]').forEach(b => b.onclick = () => {
      this.folder = b.dataset.folder || null; this.drawList();
    });

    const host = this.el.querySelector('.nlist');
    host.innerHTML = list.length ? list.map(n => {
      const p = this.previews.get(n.path);
      return `<div class="row two-line nrow ${n.path === this.path ? 'on' : ''}" data-path="${UI.esc(n.path)}" role="listitem">
        <span class="rbody">
          <span class="rmain">${UI.esc(n.name)}</span>
          <span class="rsub"><i class="npreview">${UI.esc(p && p.line ? p.line : '')}</i></span>
        </span>
        <span class="rend">
          <span class="rsub">${UI.esc(UI.ago(n.modified))}</span>
          <span class="racts"><button class="b ico sm" data-more title="More">⋯</button></span>
        </span>
      </div>`;
    }).join('') : `<div class="empty small"><b>${this.q ? 'Nothing matches' : 'No notes yet'}</b>
        <p>${this.q ? 'Try fewer words.' : 'A note is a place to put anything.'}</p></div>`;

    host.querySelectorAll('.nrow').forEach(r => {
      r.onclick = e => {
        if (e.target.closest('[data-more]')) return;
        this.open(r.dataset.path);
      };
      const more = r.querySelector('[data-more]');
      if (more) more.onclick = e => { e.stopPropagation(); this.rowMenu(more, r.dataset.path); };
    });

    this.fillPreviews(list.slice(0, 60));
  },

  /* Previews are a read per note, so they arrive after the list rather than
     holding it up, and are remembered until the file changes. */
  async fillPreviews(list) {
    for (const n of list) {
      const have = this.previews.get(n.path);
      if (have && have.modified === n.modified) continue;
      try {
        const r = await Store.readNote(n.path);
        this.previews.set(n.path, { modified: n.modified, line: previewOf(r && r.text, n.name) });
      } catch { this.previews.set(n.path, { modified: n.modified, line: '' }); }
      if (!this.el || !document.body.contains(this.el)) return;
      const row = this.el.querySelector('.nrow[data-path="' + CSS.escape(n.path) + '"] .npreview');
      if (row) row.textContent = this.previews.get(n.path).line;
    }
  },

  rowMenu(anchor, path) {
    const entry = UI.lib.find(path);
    const items = [
      { label: 'Open', run: () => this.open(path) },
      { label: 'Rename…', run: async () => {
        const name = await UI.prompt('Rename note', entry ? entry.name : '');
        if (name) await this.rename(path, name);
      } },
      { label: 'Duplicate', run: async () => {
        const r = await Store.duplicateBoard(path);
        await UI.refresh();
        UI.toast('Duplicated', r && r.path ? { action: { label: 'Open', run: () => this.open(r.path) } } : {});
      } },
      { label: 'Show in Finder', run: () => Store.revealInFinder(path) },
      { label: 'Copy as Markdown', run: async () => {
        const text = path === this.path ? this.text() : ((await Store.readNote(path)) || {}).text || '';
        await Store.clipboard(text);
        UI.toast('Copied as Markdown');
      } },
    ];
    if (UI.lib.folders.length) {
      items.push({ sep: true });
      for (const f of [{ path: '', name: 'Library root' }].concat(UI.lib.folders)) {
        if ((entry && entry.folder ? entry.folder : '') === f.path) continue;
        items.push({ label: 'Move to ' + f.name, run: async () => {
          const r = await Store.moveBoard(path, f.path || null);
          if (path === this.path && r && r.path) { this.path = r.path; Store.watchNote(this.path); this.remember(); }
          await UI.refresh();
          UI.toast('Moved to ' + f.name);
        } });
      }
    }
    items.push({ sep: true });
    items.push({ label: 'Move to trash', danger: true, run: async () => {
      const ok = await UI.confirm('Move this note to the Atlas trash? It stays recoverable in .atlas/trash.',
                                  { ok: 'Move to trash', danger: true });
      if (!ok) return;
      if (path === this.path) { await this.save(); this.close(); }
      await Store.trashBoard(path);
      this.previews.delete(path);
      await UI.refresh();
      UI.toast('Moved to trash');
    } });
    UI.menu(anchor, items);
  },

  async newNote() {
    const r = await Store.createNote(this.folder || null, 'Untitled note', '');
    await UI.refresh();
    this.open(r.path, true);
  },

  // ---------------------------------------------------------------- the note

  async open(path, fresh) {
    if (!path) return;
    if (path === this.path && this.ed) { this.focusTitle(fresh); return; }
    await this.save(false, true);
    this.path = path;
    this.remember();
    if (this.el) this.el.querySelector('.nwrap').dataset.pane = 'note';
    let r = null;
    try { r = await Store.readNote(path); } catch (e) { r = null; }
    if (!this.el || !document.body.contains(this.el)) return;
    if (!r) { UI.toast('That note would not open'); this.close(); return; }
    this.name = r.name || '';
    this.drawMain();
    this.load(r.text || '');
    Store.watchNote(path);
    this.drawList();
    if (fresh) this.focusTitle(true);
    else this.ed && this.ed.focus({ preventScroll: true });
    // Keep the route honest without a remount: the editor is already built.
    if (UI.route.name === 'note') UI.route.params.path = path;
  },

  close() {
    this.path = null; this.name = ''; this.ed = null;
    if (this.mo) { this.mo.disconnect(); this.mo = null; }
    if (this.el) { this.el.querySelector('.nwrap').dataset.pane = 'list'; this.drawMain(); }
    this.remember();
  },

  remember() {
    if (UI.settings.lastNote === this.path) return;
    UI.settings.lastNote = this.path;
    Store.writeSettings(UI.settings);
  },

  drawMain() {
    const main = this.el && this.el.querySelector('.nmain');
    if (!main) return;
    if (!this.path) {
      main.innerHTML = `<div class="empty"><b>Nothing open</b>
        <p>Pick a note on the left, or make one. ⌘N starts a new note anywhere in Atlas.</p>
        <button class="b primary nnew2">＋ New note</button></div>`;
      main.querySelector('.nnew2').onclick = () => this.newNote();
      this.ed = null;
      return;
    }

    main.innerHTML = `
      <header class="nhead">
        <button class="b ghost nback" title="All notes">‹</button>
        <input class="ntitle" spellcheck="false" value="${UI.esc(this.name)}" aria-label="Note title">
        <div class="nacts"></div>
      </header>
      <div class="nbar" hidden></div>
      <div class="ned" contenteditable="true" spellcheck="true" role="textbox"
           aria-multiline="true" translate="no"></div>
      <div class="nfoot"><span class="nwords"></span><span class="nsaved"></span></div>`;

    main.querySelector('.nback').onclick = () => {
      this.save();
      this.el.querySelector('.nwrap').dataset.pane = 'list';
    };

    const title = main.querySelector('.ntitle');
    title.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); title.blur(); this.focusEditor(); }
      if (e.key === 'Escape') { e.preventDefault(); title.value = this.name; title.blur(); }
    });
    title.addEventListener('blur', () => {
      const v = title.value.trim();
      if (!v) { title.value = this.name; return; }
      if (v !== this.name) this.rename(this.path, v);
    });

    // Share, if the share screen has landed and wants a button here.
    if (window.Share && typeof Share.button === 'function') {
      try {
        const b = Share.button({ kind: 'note', ref: this.path, title: this.name });
        if (b) main.querySelector('.nacts').appendChild(b);
      } catch (e) { Store.log('notes: share button: ' + e); }
    }

    this.ed = main.querySelector('.ned');
    this.wireEditor(this.ed);
  },

  focusTitle(select) {
    const t = this.el && this.el.querySelector('.ntitle');
    if (!t) return;
    t.focus();
    if (select !== false) t.select();
  },

  focusEditor() {
    if (!this.ed) return;
    this.ed.focus({ preventScroll: true });
    const first = this.ed.firstElementChild;
    if (first) putCaret(first, blockLen(first));
  },

  async rename(path, name) {
    if (path === this.path) await this.save();
    const r = await Store.renameBoard(path, name);
    if (!r || !r.path) { UI.toast('That rename did not work'); return; }
    if (path === this.path) {
      this.path = r.path; this.name = r.name;
      this.remember();
      Store.watchNote(this.path);
      if (UI.route.name === 'note') UI.route.params.path = r.path;
      const t = this.el && this.el.querySelector('.ntitle');
      if (t) t.value = r.name;
      Store.setTitle('Atlas — ' + r.name);
    }
    this.previews.delete(path);
    await UI.refresh();
    if (r.name !== name) UI.toast('There was already a “' + name + '” — this one is “' + r.name + '”');
  },

  // ---------------------------------------------------------------- document

  /** Put a whole Markdown document on screen. Nothing is dirty afterwards. */
  load(text) {
    const ed = this.ed;
    if (!ed) return;
    const resolve = src => mediaSrc(this.path, src);
    const frag = document.createDocumentFragment();
    const blocks = fromMarkdown(text);
    /* A rule or an image takes no caret, so a note that begins or ends with one
       has nowhere to type. Both ends get a paragraph to land in; empty ones are
       dropped again on the way out, so the file never grows a blank line for
       somewhere the caret needed to be. */
    const dead = b => b && (b.t === 'hr' || b.t === 'img');
    if (dead(blocks[0])) frag.appendChild(blockEl({ t: 'p', text: '' }, resolve));
    for (const b of blocks) frag.appendChild(blockEl(b, resolve));
    if (!blocks.length || dead(blocks[blocks.length - 1])) frag.appendChild(blockEl({ t: 'p', text: '' }, resolve));

    this.quiet(() => { ed.innerHTML = ''; ed.appendChild(frag); });
    this.lastWrittenText = toMarkdown(this.blocks());
    this.written = [this.lastWrittenText];
    this.dirty = false;
    this.held = false;
    this.bar(null);
    this.stat();
  },

  /** The current document, block by block. Only what changed is re-read. */
  blocks() {
    const ed = this.ed;
    const out = [];
    if (!ed) return out;
    for (let el = ed.firstElementChild; el; el = el.nextElementSibling) {
      if (!el.classList.contains('nb')) continue;
      if (!el._m || el._d) { el._m = readBlock(el); el._d = 0; }
      out.push(el._m);
    }
    // An empty paragraph at either end is the caret's landing place, not text.
    const blank = b => b && b.t === 'p' && !b.text;
    while (out.length && blank(out[0])) out.shift();
    while (out.length && blank(out[out.length - 1])) out.pop();
    return out;
  },

  text() { return toMarkdown(this.blocks()); },

  // ---------------------------------------------------------------- saving

  schedule() {
    this.dirty = true;
    this.touched = Date.now();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), SAVE_MS);
  },

  async save(force, leaving) {
    clearTimeout(this.saveTimer);
    if (!this.path || !this.ed) return;
    const text = this.text();
    this.dirty = false;
    if (this.held && !force) {
      this.dirty = true;
      // Leaving with the conflict unanswered: keep both, never pick a loser silently.
      if (leaving) {
        const name = (this.path.split('/').pop() || 'Note').replace(/\.note$/, '') + ' (my version)';
        try { await Store.createNote(null, name, text); UI.toast(`Kept your edits as “${name}”`); }
        catch (e) { Store.log('notes: conflict copy failed: ' + e); }
      }
      return;
    }
    if (!force && text === this.lastWrittenText) { this.stat(text); return; }
    this.lastWrittenText = text;
    this.written = this.written.concat(text).slice(-8);
    try {
      await Store.saveNote(this.path, text);
      this.savedAt = Date.now();
    } catch (e) {
      this.dirty = true;
      Store.log('notes: save failed: ' + e);
      UI.toast('That note did not save');
    }
    this.stat(text);
  },

  /** Word count and last saved, quietly, bottom right. */
  stat(text) {
    const main = this.el && this.el.querySelector('.nmain');
    if (!main || !this.path) return;
    const w = main.querySelector('.nwords'), s = main.querySelector('.nsaved');
    if (!w || !s) return;
    const t = text == null ? this.lastWrittenText : text;
    const n = wordCount(t);
    w.textContent = n === 1 ? '1 word' : n.toLocaleString() + ' words';
    s.textContent = this.savedAt ? 'Saved ' + UI.ago(this.savedAt) : '';
  },

  /** A quiet bar above the editor. `null` takes it away. */
  bar(html, wire) {
    const b = this.el && this.el.querySelector('.nbar');
    if (!b) return;
    if (!html) { b.hidden = true; b.innerHTML = ''; return; }
    b.hidden = false;
    b.innerHTML = html;
    if (wire) wire(b);
  },

  // ---------------------------------------------------------------- disk

  /* The shell calls this when the file moved underneath us. Three answers:
     it is our own write coming back (say nothing), someone is mid-sentence
     (offer, never clobber), or the note is idle (just reload it). */
  async externalChange(path) {
    if (!path || path !== this.path || !this.ed) { UI.refresh(); return; }
    let r = null;
    try { r = await Store.readNote(path); } catch { return; }
    if (!r || !this.ed || path !== this.path) return;
    const text = r.text || '';
    if (text === this.lastWrittenText || this.written.includes(text)) return;

    const busy = this.dirty || (Date.now() - this.touched) < GUARD_MS;
    if (busy) {
      this.held = true;
      this.bar(`<span>This note changed on disk while you were writing.</span>
        <span class="nbaracts"><button class="b sm" data-reload>Reload</button>
        <button class="b sm" data-mine>Keep mine</button></span>`, b => {
        b.querySelector('[data-reload]').onclick = () => { this.load(text); this.stat(); };
        b.querySelector('[data-mine]').onclick = () => { this.held = false; this.bar(null); this.save(true); };
      });
      return;
    }

    const host = UI.el, top = host ? host.scrollTop : 0;
    this.load(text);
    if (host) host.scrollTop = top;
    this.previews.delete(path);
  },

  // ---------------------------------------------------------------- editing

  /** Run a programmatic change without the observer calling it the user's. */
  quiet(fn) {
    if (this.mo) { const recs = this.mo.takeRecords(); if (recs.length) this.observed(recs); }
    const was = this._q; this._q = true;
    try { return fn(); } finally { if (this.mo) this.mo.takeRecords(); this._q = was; }
  },

  observed(recs) {
    if (this._q) return;
    let any = false;
    for (const r of recs) {
      any = true;
      this.mark(r.target);
      for (let i = 0; i < r.addedNodes.length; i++) this.mark(r.addedNodes[i]);
    }
    if (any) { this.adopt(); this.schedule(); }
  },

  mark(n) {
    if (!n || !this.ed) return;
    const el = n.nodeType === 1 ? n : n.parentNode;
    if (!el || !this.ed.contains(el)) return;
    if (el === this.ed) return;
    const b = el.closest ? el.closest('.nb') : null;
    if (b) b._d = 1;
  },

  /* WebKit will occasionally put a bare <div> or a loose text node straight
     into the host — after a paste it cannot place, or a delete across the last
     block. Anything that is not one of ours becomes a paragraph, so the
     document is always a list of blocks and never half a document. */
  adopt() {
    const ed = this.ed;
    if (!ed) return;
    const strays = [];
    for (let n = ed.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 1 && n.classList.contains('nb')) continue;
      if (n.nodeType === 3 && !n.nodeValue.trim()) continue;
      strays.push(n);
    }
    if (!strays.length) return;
    const off = caretOffset(ed);
    this.quiet(() => {
      for (const n of strays) {
        const p = document.createElement('p');
        p.className = 'nb'; p.dataset.t = 'p'; p._d = 1;
        n.replaceWith(p);
        if (n.nodeType === 1) { while (n.firstChild) p.appendChild(n.firstChild); }
        else p.appendChild(n);
        if (!p.firstChild) p.appendChild(document.createElement('br'));
      }
    });
    if (off != null) { const b = this.blockAtOffset(ed, off); if (b) putCaret(b.el, b.off); }
  },

  blockAtOffset(ed, off) {
    let seen = 0;
    for (let el = ed.firstElementChild; el; el = el.nextElementSibling) {
      const len = blockLen(el);
      if (seen + len >= off) return { el, off: off - seen };
      seen += len;
    }
    const last = ed.lastElementChild;
    return last ? { el: last, off: blockLen(last) } : null;
  },

  cur() {
    const ed = this.ed;
    if (!ed) return null;
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return null;
    let n = sel.getRangeAt(0).startContainer;
    if (n.nodeType === 3) n = n.parentNode;
    if (!n || !ed.contains(n)) return null;
    return n === ed ? ed.firstElementChild : n.closest('.nb');
  },

  /** Replace a block with a new one built from a patched model. */
  retype(el, patch, at) {
    const m = Object.assign(readBlock(el), patch);
    if (m.t !== 'li') { delete m.kind; delete m.checked; delete m.indent; delete m.num; }
    const off = at == null ? caretOffset(el) : at;
    let nb;
    this.quiet(() => {
      nb = blockEl(m, src => mediaSrc(this.path, src));
      nb._d = 1;
      el.replaceWith(nb);
    });
    if (off != null && nb.dataset.t !== 'hr' && nb.dataset.t !== 'img') putCaret(nb, off);
    this.schedule();
    return nb;
  },

  /** Everything after the caret, taken out of the block. */
  splitTail(el) {
    const sel = getSelection();
    if (!sel.rangeCount) return document.createDocumentFragment();
    const r = sel.getRangeAt(0);
    const tail = document.createRange();
    tail.selectNodeContents(el);
    try { tail.setStart(r.endContainer, r.endOffset); } catch { return document.createDocumentFragment(); }
    const frag = tail.extractContents();
    /* An empty block holds a <br> so it has somewhere to put the caret. That
       filler is furniture, not content, and carrying it into the next block
       turns it into a blank line the writer never typed — which inside a code
       fence is a blank line in their file. */
    if (!frag.textContent) {
      let onlyFiller = frag.childNodes.length > 0;
      frag.childNodes.forEach(n => { if (!(n.nodeType === 1 && n.nodeName === 'BR')) onlyFiller = false; });
      if (onlyFiller) return document.createDocumentFragment();
    }
    return frag;
  },

  insertAfter(el, model, frag) {
    let nb;
    this.quiet(() => {
      nb = blockEl(model, src => mediaSrc(this.path, src));
      nb._d = 1;
      if (frag && frag.childNodes.length) {
        const br = nb.querySelector(':scope > br');
        if (br) br.remove();
        nb.appendChild(frag);
      }
      if (!nb.textContent && !nb.querySelector('br, img, hr')) nb.appendChild(document.createElement('br'));
      el.after(nb);
    });
    this.renumber();
    this.schedule();
    return nb;
  },

  /** Numbers are a property of position. Re-stamp them after any list change. */
  renumber() {
    const ed = this.ed;
    if (!ed) return;
    const els = [];
    for (let el = ed.firstElementChild; el; el = el.nextElementSibling) els.push(el);
    const nums = numbering(els.map(el => el.dataset.t === 'li'
      ? { t: 'li', kind: el.dataset.k, indent: +el.dataset.i || 0, num: +el.dataset.n || 1 }
      : { t: el.dataset.t }));
    this.quiet(() => {
      els.forEach((el, j) => {
        if (el.dataset.t === 'li' && el.dataset.k === 'number' && String(nums[j]) !== el.dataset.n) {
          el.dataset.n = String(nums[j]);
          el._d = 1;
        }
      });
    });
  },

  setIndent(el, i) {
    this.quiet(() => { el.dataset.i = String(i); el._d = 1; });
    this.renumber();
    this.schedule();
  },

  // ---------------------------------------------------------------- wiring

  wireEditor(ed) {
    ed.addEventListener('beforeinput', e => this.onBeforeInput(e));
    ed.addEventListener('input', e => this.onInput(e));
    ed.addEventListener('keydown', e => this.onKey(e));
    ed.addEventListener('paste', e => this.onPaste(e));
    ed.addEventListener('drop', e => this.onDrop(e));
    ed.addEventListener('dragover', e => { if (e.dataTransfer && e.dataTransfer.types.includes('Files')) e.preventDefault(); });
    ed.addEventListener('click', e => this.onClick(e));
    ed.addEventListener('blur', () => this.save());
    ed.addEventListener('focus', () => { this.touched = Date.now(); });

    this.mo = new MutationObserver(recs => this.observed(recs));
    this.mo.observe(ed, { childList: true, subtree: true, characterData: true, attributes: false });
  },

  onClick(e) {
    const ck = e.target.closest && e.target.closest('.ck');
    if (ck) {
      const b = ck.closest('.nb');
      e.preventDefault();
      this.quiet(() => { b.dataset.c = b.dataset.c === '1' ? '0' : '1'; b._d = 1; });
      this.schedule();
      return;
    }
    const a = e.target.closest && e.target.closest('.nlink');
    if (a && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const url = a.dataset.href || a.getAttribute('href') || '';
      if (/^(?:https?:\/\/|mailto:)/i.test(url)) Store.openURL(url);
      else UI.toast('That link goes nowhere Atlas can open');
    }
  },

  // ------------------------------------------------------------- beforeinput
  //
  // Enter, Backspace and Delete are the three places WebKit's idea of a
  // document and ours differ, so all three are done by hand.

  onBeforeInput(e) {
    const t = e.inputType;
    if (t === 'formatBold' || t === 'formatItalic' || t === 'formatUnderline') {
      e.preventDefault();
      if (t === 'formatBold') this.wrapSel('strong');
      if (t === 'formatItalic') this.wrapSel('em');
      return;
    }
    if (t === 'insertParagraph') { this.onEnter(e); return; }
    if (t === 'deleteContentBackward') { this.onBackspace(e); return; }
    if (t === 'deleteContentForward') { this.onForward(e); return; }
    this.touched = Date.now();
  },

  onEnter(e) {
    const el = this.cur();
    if (!el) return;
    e.preventDefault();
    this.touched = Date.now();
    const t = el.dataset.t;

    /* A fence you cannot get out of is a trap. Enter on a trailing empty line
       leaves it, the way it leaves a list — and ⌘↩ leaves from anywhere. */
    if (t === 'code') {
      const sel = getSelection();
      const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      let before = '', after = '';
      if (r) {
        const a = r.cloneRange(); a.selectNodeContents(el); a.setEnd(r.startContainer, r.startOffset);
        const b = r.cloneRange(); b.selectNodeContents(el); b.setStart(r.endContainer, r.endOffset);
        before = a.toString(); after = b.toString();
      }
      const onBlankLastLine = /\n[ \t]*$/.test(before) && !after.replace(/\n$/, '');
      if ((e.metaKey || e.ctrlKey) || onBlankLastLine) {
        if (onBlankLastLine && !(e.metaKey || e.ctrlKey)) {
          // Take the blank line with us; it was the way out, not content.
          const keep = before.replace(/\n[ \t]*$/, '').length;
          this.quiet(() => {
            const p = this.pointAt(el, keep);
            if (p && r) { const d = document.createRange(); d.setStart(p.node, p.at); d.setEnd(r.startContainer, r.startOffset); d.deleteContents(); }
            el._d = 1;
          });
        }
        const nb = this.insertAfter(el, { t: 'p', text: '' });
        putCaret(nb, 0);
        return;
      }
      this.insertText('\n');
      return;
    }

    if (t === 'hr' || t === 'img') {
      const nb = this.insertAfter(el, { t: 'p', text: '' });
      putCaret(nb, 0);
      return;
    }

    // Two shortcuts only make sense once the line is finished.
    if (t === 'p') {
      const raw = inlineFrom(el).replace(/\n+$/, '');
      let m;
      if ((m = /^```(\S*)$/.exec(raw))) {
        const nb = this.retype(el, { t: 'code', lang: m[1] || '', text: '', closed: true }, null);
        putCaret(nb, 0);
        return;
      }
      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(raw)) {
        const hr = this.retype(el, { t: 'hr' }, null);
        const nb = this.insertAfter(hr, { t: 'p', text: '' });
        putCaret(nb, 0);
        return;
      }
    }

    if (t === 'li') {
      if (!blockLen(el)) {
        if ((+el.dataset.i || 0) > 0) { this.setIndent(el, 0); putCaret(el, 0); return; }
        const nb = this.retype(el, { t: 'p', text: '' }, 0);
        putCaret(nb, 0);
        return;
      }
      const tail = this.splitTail(el);
      const nb = this.insertAfter(el, { t: 'li', kind: el.dataset.k, checked: false,
                                        indent: +el.dataset.i || 0, text: '' }, tail);
      this.mark(el); el._d = 1;
      putCaret(nb, 0);
      return;
    }

    if (t === 'quote') {
      if (!blockLen(el)) { const nb = this.retype(el, { t: 'p', text: '' }, 0); putCaret(nb, 0); return; }
      const tail = this.splitTail(el);
      const nb = this.insertAfter(el, { t: 'quote', text: '' }, tail);
      el._d = 1;
      putCaret(nb, 0);
      return;
    }

    // Headings and paragraphs both continue as a paragraph.
    const tail = this.splitTail(el);
    const nb = this.insertAfter(el, { t: 'p', text: '' }, tail);
    el._d = 1;
    if (!el.firstChild) this.quiet(() => el.appendChild(document.createElement('br')));
    putCaret(nb, 0);
  },

  onBackspace(e) {
    const el = this.cur();
    if (!el) return;
    const sel = getSelection();
    if (!sel.isCollapsed) { this.touched = Date.now(); return; }   // a range delete is WebKit's
    if (caretOffset(el) !== 0) { this.touched = Date.now(); return; }
    e.preventDefault();
    this.touched = Date.now();
    const t = el.dataset.t;

    if (t === 'li' && (+el.dataset.i || 0) > 0) { this.setIndent(el, 0); putCaret(el, 0); return; }
    if (t !== 'p') { const nb = this.retype(el, { t: 'p' }, 0); putCaret(nb, 0); return; }

    const prev = el.previousElementSibling;
    if (!prev) return;
    if (prev.dataset.t === 'hr' || prev.dataset.t === 'img') {
      this.quiet(() => prev.remove());
      this.schedule();
      putCaret(el, 0);
      return;
    }
    const at = blockLen(prev);
    this.quiet(() => {
      const br = prev.querySelector(':scope > br:last-child');
      if (br && !at) br.remove();
      for (let n = el.firstChild; n;) {
        const next = n.nextSibling;
        if (!(n.nodeType === 1 && n.hasAttribute('data-skip'))) prev.appendChild(n);
        else n.remove();
        n = next;
      }
      el.remove();
      prev._d = 1;
    });
    this.renumber();
    this.schedule();
    putCaret(prev, at);
  },

  onForward(e) {
    const el = this.cur();
    if (!el) return;
    const sel = getSelection();
    if (!sel.isCollapsed) { this.touched = Date.now(); return; }
    if (caretOffset(el) !== blockLen(el)) { this.touched = Date.now(); return; }
    const next = el.nextElementSibling;
    if (!next) { e.preventDefault(); return; }
    e.preventDefault();
    this.touched = Date.now();
    if (next.dataset.t === 'hr' || next.dataset.t === 'img') {
      this.quiet(() => next.remove());
      this.schedule();
      return;
    }
    const at = blockLen(el);
    this.quiet(() => {
      const br = el.querySelector(':scope > br:last-child');
      if (br && !at) br.remove();
      for (let n = next.firstChild; n;) {
        const nx = n.nextSibling;
        if (!(n.nodeType === 1 && n.hasAttribute('data-skip'))) el.appendChild(n);
        else n.remove();
        n = nx;
      }
      next.remove();
      el._d = 1;
    });
    this.renumber();
    this.schedule();
    putCaret(el, at);
  },

  // ------------------------------------------------------------- input
  //
  // Markdown as you type. Only ever at the very start of a block, and only on
  // the space (or the bracket) that completes the prefix, so `-` in the middle
  // of a sentence is a hyphen.

  onInput(e) {
    this.touched = Date.now();
    if (e.inputType !== 'insertText' && e.inputType !== 'insertCompositionText') return;
    const el = this.cur();
    if (!el || el.dataset.t === 'code') return;
    const off = caretOffset(el);
    if (!off || off > 8) return;
    const head = inlineFrom(el).slice(0, off);
    let m, patch = null;

    if ((m = /^(#{1,3}) $/.exec(head)))                   patch = { t: 'h', level: m[1].length };
    else if ((m = /^[-*+] \[([ xX])\] $/.exec(head)))      patch = { t: 'li', kind: 'check', checked: m[1] !== ' ', indent: 0 };
    else if ((m = /^\[([ xX]?)\] $/.exec(head)))           patch = { t: 'li', kind: 'check', checked: (m[1] || ' ') !== ' ', indent: 0 };
    else if (/^[-*+] $/.test(head))                        patch = { t: 'li', kind: 'bullet', indent: 0 };
    else if ((m = /^(\d{1,9})[.)] $/.exec(head)))          patch = { t: 'li', kind: 'number', num: +m[1], indent: 0 };
    else if (/^> $/.test(head))                            patch = { t: 'quote' };
    if (!patch) return;

    // Take the prefix out, then change what the block is.
    this.quiet(() => {
      const r = document.createRange();
      r.selectNodeContents(el);
      const end = this.pointAt(el, off);
      if (!end) return;
      r.setEnd(end.node, end.at);
      r.deleteContents();
      el._d = 1;
    });
    const nb = this.retype(el, patch, 0);
    putCaret(nb, 0);
  },

  pointAt(el, n) { return pointIn(el, n); },

  // ------------------------------------------------------------- keys

  onKey(e) {
    const meta = e.metaKey || e.ctrlKey;
    const el = this.cur();

    if (e.key === 'Tab') {
      e.preventDefault();
      if (!el) return;
      if (el.dataset.t === 'code') { if (!e.shiftKey) this.insertText('  '); return; }
      if (el.dataset.t === 'li') this.setIndent(el, e.shiftKey ? 0 : 1);
      return;
    }

    if (e.altKey && !meta && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      if (!el) return;
      const sib = e.key === 'ArrowUp' ? el.previousElementSibling : el.nextElementSibling;
      if (!sib) return;
      const off = caretOffset(el);
      this.quiet(() => { if (e.key === 'ArrowUp') sib.before(el); else sib.after(el); el._d = 1; });
      this.renumber();
      this.schedule();
      if (off != null) putCaret(el, off);
      return;
    }

    if (!meta) return;
    const k = e.key.toLowerCase();

    if (e.shiftKey && (k === '7' || k === '8' || k === '9' || e.code === 'Digit7' || e.code === 'Digit8' || e.code === 'Digit9')) {
      const digit = e.code === 'Digit7' ? '7' : e.code === 'Digit8' ? '8' : e.code === 'Digit9' ? '9' : k;
      if ('789'.includes(digit)) {
        e.preventDefault(); e.stopPropagation();
        const kind = digit === '7' ? 'bullet' : digit === '8' ? 'number' : 'check';
        if (el) this.toggleList(el, kind);
        return;
      }
    }

    if (e.shiftKey) return;

    if (k === 'b') { e.preventDefault(); e.stopPropagation(); this.wrapSel('strong'); return; }
    if (k === 'i') { e.preventDefault(); e.stopPropagation(); this.wrapSel('em'); return; }
    if (k === 'e') { e.preventDefault(); e.stopPropagation(); this.wrapSel('code'); return; }
    if (k === 'k') {
      // ⌘K is the palette too. With something selected it is a link; with
      // nothing selected the palette is what you meant.
      const sel = getSelection();
      if (!sel || sel.isCollapsed) return;
      e.preventDefault(); e.stopPropagation();
      this.makeLink();
      return;
    }
  },

  toggleList(el, kind) {
    const same = el.dataset.t === 'li' && el.dataset.k === kind;
    const nb = same ? this.retype(el, { t: 'p' }, caretOffset(el))
                    : this.retype(el, { t: 'li', kind, checked: false, indent: +el.dataset.i || 0 }, caretOffset(el));
    this.renumber();
    nb.focus && this.ed.focus({ preventScroll: true });
  },

  insertText(s) {
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    r.deleteContents();
    const n = document.createTextNode(s);
    r.insertNode(n);
    r.setStartAfter(n); r.collapse(true);
    sel.removeAllRanges(); sel.addRange(r);
    this.mark(n);
    this.schedule();
  },

  /* Bold, italic and code without execCommand, which in WebKit produces
     <span style> as happily as <b> and would put foreign styling in the file.
     Everything is done in character offsets rather than node references,
     because the DOM under a selection is rearranged by the very edit we are
     making — and because that is what lets one ⌘B cover three paragraphs. */
  wrapSel(tag) {
    const ed = this.ed;
    const sel = getSelection();
    if (!ed || !sel || !sel.rangeCount || sel.isCollapsed) return;
    const r = sel.getRangeAt(0);
    if (!ed.contains(r.commonAncestorContainer)) return;

    const dead = { code: 1, hr: 1, img: 1 };
    const blocks = [];
    for (let el = ed.firstElementChild; el; el = el.nextElementSibling) {
      if (!el.classList.contains('nb') || dead[el.dataset.t]) continue;
      if (r.intersectsNode(el)) blocks.push(el);
    }
    if (!blocks.length) return;

    // Where the selection starts and ends inside each block, measured now.
    const spans = blocks.map(el => {
      const a = el.contains(r.startContainer) || el === r.startContainer
        ? offsetIn(el, r.startContainer, r.startOffset) : 0;
      const z = el.contains(r.endContainer) || el === r.endContainer
        ? offsetIn(el, r.endContainer, r.endOffset) : blockLen(el);
      return [a, z];
    });

    const nearest = node => {
      let n = node && node.nodeType === 3 ? node.parentNode : node;
      while (n && n !== ed) {
        const t = n.nodeName.toLowerCase();
        if (t === tag || (tag === 'strong' && t === 'b') || (tag === 'em' && t === 'i')) return n;
        n = n.parentNode;
      }
      return null;
    };

    // Already formatted? Ask about the characters inside the selection, not
    // about the boundary they sit on.
    const p0 = pointIn(blocks[0], spans[0][0], true);
    const p1 = pointIn(blocks[0], Math.max(spans[0][0], spans[0][1] - 1), true);
    const have = p0 && nearest(p0.node);
    const off = !!(have && p1 && have.contains(p1.node));

    this.quiet(() => {
      blocks.forEach((el, i) => {
        const [a, z] = spans[i];
        if (a >= z) return;
        const sr = selectIn(el, a, z);
        if (!sr) return;
        if (off) {
          const ip = pointIn(el, a, true);
          const tgt = nearest(ip ? ip.node : sr.startContainer);
          if (tgt) {
            const parent = tgt.parentNode;
            while (tgt.firstChild) parent.insertBefore(tgt.firstChild, tgt);
            tgt.remove();
          }
        } else {
          const frag = sr.extractContents();
          const w = document.createElement(tag);
          w.appendChild(frag);
          if (tag === 'code') w.textContent = w.textContent;   // no formatting inside code
          sr.insertNode(w);
        }
        el.normalize();            // no empty text nodes left for the caret to find
        el._d = 1;
      });
    });

    // Put the selection back where the writer left it.
    const first = blocks[0], last = blocks[blocks.length - 1];
    const a = spans[0][0], z = spans[spans.length - 1][1];
    if (first === last) selectIn(first, a, z);
    else {
      const p = pointIn(first, a), q = pointIn(last, z);
      if (p && q) {
        const nr = document.createRange();
        nr.setStart(p.node, p.at); nr.setEnd(q.node, q.at);
        sel.removeAllRanges(); sel.addRange(nr);
      }
    }
    this.schedule();
  },

  async makeLink() {
    const ed = this.ed;
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return;
    const saved = sel.getRangeAt(0).cloneRange();
    const seed = /^https?:\/\//i.test(saved.toString().trim()) ? saved.toString().trim() : 'https://';
    const url = await UI.prompt('Link to', seed);
    if (!url || !ed || !document.body.contains(ed)) return;
    ed.focus({ preventScroll: true });
    sel.removeAllRanges(); sel.addRange(saved);
    this.quiet(() => {
      const frag = saved.extractContents();
      const a = document.createElement('a');
      a.className = 'nlink';
      a.dataset.href = url;
      if (/^(?:https?:\/\/|mailto:)/i.test(url)) a.setAttribute('href', url);
      a.appendChild(frag);
      saved.insertNode(a);
      const nr = document.createRange();
      nr.selectNodeContents(a); nr.collapse(false);
      sel.removeAllRanges(); sel.addRange(nr);
      const b = this.cur();
      if (b) b._d = 1;
    });
    this.schedule();
  },

  // ------------------------------------------------------------- paste & drop

  onPaste(e) {
    const dt = e.clipboardData;
    if (!dt) return;
    e.preventDefault();
    this.touched = Date.now();

    const files = [];
    for (let i = 0; i < (dt.files ? dt.files.length : 0); i++) {
      if (/^image\//.test(dt.files[i].type)) files.push(dt.files[i]);
    }
    if (files.length) { this.insertImages(files); return; }

    let text = dt.getData('text/plain');
    if (!text) {
      const html = dt.getData('text/html');
      if (html) text = htmlToMarkdown(html);
    }
    if (!text) return;
    this.insertMarkdown(text);
  },

  onDrop(e) {
    const dt = e.dataTransfer;
    if (!dt || !dt.files || !dt.files.length) return;
    const files = [];
    for (let i = 0; i < dt.files.length; i++) if (/^image\//.test(dt.files[i].type)) files.push(dt.files[i]);
    if (!files.length) return;
    e.preventDefault();
    const r = document.caretRangeFromPoint && document.caretRangeFromPoint(e.clientX, e.clientY);
    if (r && this.ed.contains(r.startContainer)) {
      const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    }
    this.insertImages(files);
  },

  /** Text on the clipboard becomes blocks; one line stays one line. */
  insertMarkdown(text) {
    const s = String(text).replace(/\r\n?/g, '\n');
    const el = this.cur();
    if (!el) return;

    if (!s.includes('\n')) {
      if (el.dataset.t === 'code') { this.insertText(s); return; }
      const sel = getSelection();
      const r = sel.getRangeAt(0);
      this.quiet(() => {
        r.deleteContents();
        const tmp = document.createElement('div');
        tmp.innerHTML = inlineHTML(s, src => mediaSrc(this.path, src));
        const frag = document.createDocumentFragment();
        while (tmp.firstChild) frag.appendChild(tmp.firstChild);
        const last = frag.lastChild;
        r.insertNode(frag);
        if (last) { const nr = document.createRange(); nr.setStartAfter(last); nr.collapse(true);
                    sel.removeAllRanges(); sel.addRange(nr); }
        el._d = 1;
      });
      this.schedule();
      return;
    }

    if (el.dataset.t === 'code') { this.insertText(s); return; }

    const blocks = fromMarkdown(s);
    if (!blocks.length) return;
    const tail = this.splitTail(el);
    const resolve = src => mediaSrc(this.path, src);
    let at = el, lastEl = null;
    this.quiet(() => {
      for (const b of blocks) {
        delete b.raw;
        delete b.gap;              // it is going somewhere else now
        const nb = blockEl(b, resolve);
        nb._d = 1;
        at.after(nb); at = nb; lastEl = nb;
      }
      el._d = 1;
    });
    // Whatever was after the caret goes on after the paste.
    if (tail.childNodes.length && lastEl) {
      if (lastEl.dataset.t === 'hr' || lastEl.dataset.t === 'img') {
        this.insertAfter(lastEl, { t: 'p', text: '' }, tail);
      } else {
        this.quiet(() => {
          const br = lastEl.querySelector(':scope > br:last-child');
          if (br) br.remove();
          lastEl.appendChild(tail);
        });
      }
    }
    if (!blockLen(el) && el.dataset.t === 'p' && el.previousElementSibling) {
      this.quiet(() => el.remove());
    }
    this.renumber();
    this.schedule();
    if (lastEl) putCaret(lastEl, blockLen(lastEl));
  },

  async insertImages(files) {
    const el = this.cur();
    if (!el || !this.path) return;
    for (const f of files) {
      try {
        const b64 = await asBase64(f);
        const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/gi, '');
        const r = await Store.writeMediaTo(this.path, b64, ext);
        if (!r || !r.name || !this.ed) continue;
        const src = /^data:/.test(r.name) ? r.name : 'media/' + r.name;
        const host = this.cur() || this.ed.lastElementChild;
        const img = this.insertAfter(host, { t: 'img', alt: f.name.replace(/\.[^.]+$/, ''), src });
        const p = this.insertAfter(img, { t: 'p', text: '' });
        putCaret(p, 0);
      } catch (e) { Store.log('notes: image paste: ' + e); UI.toast('That image would not go in'); }
    }
    this.schedule();
  },
};

function asBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/* Pasted HTML, when there is no plain text to prefer. Reduced to the subset on
   the way in, so nothing foreign ever reaches the document — this produces
   Markdown text, which then goes through the same parser as everything else. */
function htmlToMarkdown(html) {
  const doc = document.implementation.createHTMLDocument('');
  doc.body.innerHTML = String(html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|meta|link)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|style|meta|link)\b[^>]*>/gi, '');
  const out = [];

  const inline = node => {
    let s = '';
    node.childNodes.forEach(n => {
      if (n.nodeType === 3) { s += n.nodeValue.replace(/ /g, ' ').replace(/\s+/g, ' '); return; }
      if (n.nodeType !== 1) return;
      const tag = n.nodeName.toLowerCase();
      if (tag === 'br') { s += '\n'; return; }
      if (tag === 'img') { s += '![' + (n.getAttribute('alt') || '') + '](' + (n.getAttribute('src') || '') + ')'; return; }
      const inner = inline(n);
      if (!inner && tag !== 'img') return;
      if (tag === 'strong' || tag === 'b') s += '**' + inner + '**';
      else if (tag === 'em' || tag === 'i') s += '*' + inner + '*';
      else if (tag === 'code' || tag === 'kbd' || tag === 'samp') s += '`' + inner + '`';
      else if (tag === 'a') {
        const href = n.getAttribute('href') || '';
        s += href ? '[' + inner + '](' + href + ')' : inner;
      } else s += inner;
    });
    return s;
  };

  const walk = (node, depth) => { node.childNodes.forEach(n => walkOne(n, depth)); };

  const walkOne = (n, depth) => {
    {
      if (n.nodeType === 3) { const t = n.nodeValue.trim(); if (t) out.push(t, ''); return; }
      if (n.nodeType !== 1) return;
      const tag = n.nodeName.toLowerCase();
      if (/^h[1-6]$/.test(tag)) { out.push('#'.repeat(Math.min(3, +tag[1])) + ' ' + inline(n).trim(), ''); return; }
      if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'header' || tag === 'footer') {
        const t = inline(n).trim();
        if (t) { out.push(t, ''); return; }
        walk(n, depth); return;
      }
      if (tag === 'blockquote') { inline(n).trim().split('\n').forEach(l => out.push('> ' + l)); out.push(''); return; }
      if (tag === 'pre') { out.push('```', n.textContent.replace(/\n$/, ''), '```', ''); return; }
      if (tag === 'hr') { out.push('---', ''); return; }
      if (tag === 'img') { out.push('![' + (n.getAttribute('alt') || '') + '](' + (n.getAttribute('src') || '') + ')', ''); return; }
      if (tag === 'ul' || tag === 'ol') {
        let i = 1;
        n.childNodes.forEach(li => {
          if (li.nodeType !== 1 || li.nodeName.toLowerCase() !== 'li') return;
          const clone = li.cloneNode(true);
          clone.querySelectorAll('ul, ol').forEach(x => x.remove());
          const pad = '    '.repeat(Math.min(1, depth));
          out.push(pad + (tag === 'ol' ? (i++) + '. ' : '- ') + inline(clone).trim());
          // Only the nested lists, not the item's own text again.
          li.querySelectorAll(':scope > ul, :scope > ol').forEach(sub => walkOne(sub, depth + 1));
        });
        if (!depth) out.push('');
        return;
      }
      if (tag === 'table' || tag === 'br') { const t = inline(n).trim(); if (t) out.push(t, ''); return; }
      walk(n, depth);
    }
  };

  walk(doc.body, 0);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------- registration

UI.register('notes', Screen);
UI.register('note', Screen);

window.Notes = Object.assign(window.Notes || {}, PURE, {
  externalChange(path) {
    try { return Screen.externalChange(path); }
    catch (e) { Store.log('notes: externalChange: ' + e); }
  },
  open(path) {
    if (!path) return UI.go('notes');
    if (Screen.el && document.body.contains(Screen.el)) return Screen.open(path);
    return UI.go('note', { path });
  },
  /** The screen, for the palette and anything else that wants the open note. */
  screen: Screen,
});

UI.palette.command('Copy this note as Markdown', async () => {
  if (!Screen.path) { UI.toast('No note open'); return; }
  await Store.clipboard(Screen.text());
  UI.toast('Copied as Markdown');
}, 'Note');

})();
