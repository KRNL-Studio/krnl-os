// Runs today's step handling (transformSteps in hub/convex/prosemirror.ts:208, on prosemirror-model
// 1.25.12 and prosemirror-transform 1.12.1) over step sequences made from the document corpus, and
// writes what it gives, for krnl-docs to match:
//   ./node_modules/.bin/tsx gen-steps.ts > ../../crates/krnl-docs/tests/fixtures/steps.json
// The steps are made with today's own Transform helpers at random positions, then changed at random,
// and written by hand to be broken or hostile. The seed is fixed, so each run writes the same file.
import { readFileSync } from 'node:fs';
import type { Node } from '@tiptap/pm/model';
import { canJoin, findWrapping, joinPoint, liftTarget, Step, Transform } from '@tiptap/pm/transform';
import { blocksNode, checkDocument, documentSchema, parseDocument } from '../../../hub/convex/lib/document';
import { fail } from '../../../hub/convex/lib/access';

// A copy of today's transformSteps (hub/convex/prosemirror.ts:208), which the module keeps to itself.
function transformSteps(live: Node, steps: string[]) {
  if (steps.length > 1000 || steps.reduce((size, s) => size + s.length, 0) > 2_000_000)
    fail('bad_request', 'Too many or too large document steps');
  const transform = new Transform(live);
  try {
    for (const step of steps) transform.step(Step.fromJSON(documentSchema(), JSON.parse(step)));
    checkDocument(transform.doc);
  } catch {
    fail('bad_request', 'Invalid document steps');
  }
  return transform.doc;
}

const S = documentSchema();
const N = S.nodes;
const M = S.marks;

// ---------------------------------------------------------------- what krnl-docs does differently
// krnl-docs refuses a few things today accepts. Each case today accepts that touches one of them is
// marked, from what today does, so the Rust test can expect the refusal and count it.

// Text cut through a surrogate pair, or a step holding half of one: Rust strings cannot hold it.
// Every text node today makes goes through withText, so watching it sees every cut.
const textProto = Object.getPrototypeOf(S.text('x'));
const withText = textProto.withText;
let halfPair = false;
textProto.withText = function (this: Node, text: string) {
  if (!text.isWellFormed()) halfPair = true;
  return withText.call(this, text);
};

const MAX_JSON_DEPTH = 512; // krnl-docs' MAX_STORED_JSON_DEPTH
const MAX_NESTING = 256; // krnl-docs' MAX_STEPS_DOC_NESTING
const MAX_SIZE = 1 << 22; // krnl-docs' MAX_STEPS_DOC_SIZE

/** How deep JSON text nests, counted as krnl-docs counts it (brackets outside strings). */
function jsonDepth(text: string) {
  let depth = 0, max = 0, inString = false, escaped = false;
  for (const c of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') max = Math.max(max, ++depth);
    else if (c === ']' || c === '}') depth = Math.max(0, depth - 1);
  }
  return max;
}
const illFormed = (v: any): boolean =>
  typeof v === 'string'
    ? !v.isWellFormed()
    : Array.isArray(v)
      ? v.some(illFormed)
      : v && typeof v === 'object'
        ? Object.entries(v).some(([k, x]) => !k.isWellFormed() || illFormed(x))
        : false;
const nesting = (node: Node): number => {
  let max = 0;
  node.forEach((child) => (max = Math.max(max, nesting(child))));
  return node.isLeaf ? 0 : 1 + max;
};
const positions: Record<string, string[]> = {
  replace: ['from', 'to'],
  replaceAround: ['from', 'to', 'gapFrom', 'gapTo', 'insert'],
  addMark: ['from', 'to'],
  removeMark: ['from', 'to'],
  addNodeMark: ['pos'],
  removeNodeMark: ['pos'],
  attr: ['pos'],
};
const notWhole = (v: any) => typeof v === 'number' && !Number.isSafeInteger(v);
function fractional(json: any) {
  if (!json || !json.stepType) return false;
  const type = String(json.stepType);
  if (!Object.hasOwn(positions, type)) return false;
  if (positions[type].some((f) => notWhole(json[f]))) return true;
  const slice = json.slice;
  return (type === 'replace' || type === 'replaceAround') && !!slice && (notWhole(slice.openStart) || notWhole(slice.openEnd));
}
/** Object keys krnl-docs writes in another order: serde_json keeps an attribute's object sorted. */
function keyOrder(doc: Node) {
  const sorted = (v: any): boolean => {
    if (Array.isArray(v)) return v.every(sorted);
    if (!v || typeof v !== 'object') return true;
    const keys = Object.keys(v);
    const bytes = [...keys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return keys.every((k, i) => k === bytes[i]) && Object.values(v).every(sorted);
  };
  let differs = false;
  doc.descendants((node) => {
    // An attribute's own order is the type's, which krnl-docs keeps; only values inside it are sorted.
    const values = (attrs: object) => Object.values(attrs).every(sorted);
    if (!values(node.attrs) || node.marks.some((m) => !values(m.attrs))) differs = true;
  });
  return differs;
}

/** What krnl-docs refuses of steps today accepted. */
function deviations(live: Node, steps: string[], result: Node) {
  const kinds = new Set<string>();
  if (halfPair) kinds.add('surrogate');
  let doc = live;
  for (const text of steps) {
    if (jsonDepth(text) > MAX_JSON_DEPTH) kinds.add('nesting');
    const json = JSON.parse(text, (_k, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) kinds.add('infinite');
      return v;
    });
    if (illFormed(json)) kinds.add('surrogate');
    if (fractional(json)) kinds.add('fractional');
    doc = Step.fromJSON(S, json).apply(doc).doc!;
    if (doc.content.size > MAX_SIZE) kinds.add('large');
    if (nesting(doc) > MAX_NESTING) kinds.add('deep');
  }
  if (jsonDepth(JSON.stringify(result.toJSON())) > MAX_JSON_DEPTH) kinds.add('nesting');
  if (keyOrder(result)) kinds.add('keyOrder');
  return [...kinds].sort();
}

// ---------------------------------------------------------------- the corpus and the cases

const corpus = JSON.parse(readFileSync('../../crates/krnl-docs/tests/fixtures/documents.json', 'utf8'));
const documents: { name: string; content: string }[] = corpus.cases
  .filter((c: any) => 'pmString' in c)
  .map((c: any) => ({ name: c.name, content: c.pmString }));
const docs = documents.map((d) => parseDocument(d.content));

type Run = { prefix: string; fill: string; fillTimes: number; suffix: string; times: number };
const expand = (runs: Run[]) =>
  runs.flatMap((r) => Array(r.times).fill(r.prefix + r.fill.repeat(r.fillTimes) + r.suffix) as string[]);

const cases: any[] = [];
const errorMessage = (e: any) => e?.data?.message ?? String(e?.message ?? e);

function record(name: string, doc: number, steps: string[] | null, runs?: Run[]) {
  const input = runs ? expand(runs) : steps!;
  halfPair = false;
  const out: any = { name, doc, ...(runs ? { stepsGen: runs } : { steps: input }) };
  try {
    const result = transformSteps(docs[doc], input);
    out.result = JSON.stringify(result.toJSON());
    const kinds = deviations(docs[doc], input, result);
    if (kinds.length) out.deviation = kinds;
  } catch (e) {
    out.error = errorMessage(e);
  }
  cases.push(out);
}

// mulberry32, so the cases are the same on every run.
let seed = 186;
const rand = () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
let ids = 0;
const freshId = () => `s${++ids}`;
const docIndex = () => int(0, docs.length - 1);

const texts = ['x', 'Hello', ' and ', '👋🏽', '日本語', 'a😀b', '\n', 'é', '"q" \\ \t', 'two words here', '𝒳'];
const markChoices = () => [
  M.bold.create(),
  M.italic.create(),
  M.underline.create(),
  M.strike.create(),
  M.code.create(),
  M.textColor.create({ stringValue: pick(['red', 'blue']) }),
  M.backgroundColor.create({ stringValue: 'yellow' }),
  M.link.create({ href: pick(['https://x.test', 'https://y.test/a']) }),
];
const textblockTypes = [
  N.paragraph,
  N.heading,
  N.codeBlock,
  N.quote,
  N.bulletListItem,
  N.numberedListItem,
  N.checkListItem,
  N.toggleListItem,
];
const blockTypes = [...textblockTypes, N.divider, N.image, N.file, N.blockContainer, N.blockGroup, N.tableParagraph];

function textRanges(doc: Node) {
  const found: [number, number][] = [];
  doc.descendants((n, p) => {
    if (n.isTextblock) found.push([p + 1, p + 1 + n.content.size]);
  });
  return found;
}
function textPos(doc: Node) {
  const ranges = textRanges(doc);
  if (!ranges.length || rand() < 0.15) return int(0, doc.content.size);
  const [a, b] = pick(ranges);
  return int(a, b);
}
function range(doc: Node): [number, number] {
  const a = textPos(doc);
  const b = rand() < 0.6 ? Math.min(doc.content.size, a + int(0, 12)) : textPos(doc);
  return a <= b ? [a, b] : [b, a];
}
function nodePositions(doc: Node, keep: (n: Node) => boolean = () => true) {
  const found: number[] = [];
  doc.descendants((n, p) => {
    if (keep(n)) found.push(p);
  });
  return found;
}
function existingId(doc: Node) {
  const found: string[] = [];
  doc.descendants((n) => {
    if (n.type === N.blockContainer) found.push(n.attrs.id);
  });
  return found.length ? pick(found) : 'none';
}
const attrNames = ['id', 'textColor', 'backgroundColor', 'textAlignment', 'level', 'checked', 'start', 'language', 'url', 'name', 'isToggleable', 'colspan', 'unknownAttr', '__proto__'];
function randomValue(doc: Node): unknown {
  return pick<unknown>([
    'red',
    'center',
    2,
    3,
    true,
    false,
    null,
    undefined,
    freshId(),
    existingId(doc),
    '',
    'x'.repeat(201),
    1.5,
    -0,
    1e21,
    0.000001,
    1e-7,
    123456789012345680000,
    2 ** 53 + 2,
    { a: 1, b: [2, { c: null }] },
    [1, 'two', 3.25],
    '😀 wide',
  ]);
}
function randomBlocks() {
  const blocks: unknown[] = [];
  for (let i = int(1, 3); i > 0; i--)
    blocks.push(
      pick([
        { id: freshId(), type: 'paragraph', content: pick(['typed', 'Hello world', '', 'emoji 👋🏽']) },
        { id: freshId(), type: 'heading', props: { level: 2 }, content: 'Heading' },
        { id: freshId(), type: 'bulletListItem', content: 'item', children: [{ id: freshId(), type: 'paragraph', content: 'child' }] },
        { id: freshId(), type: 'paragraph', content: [{ type: 'mention', props: { memberId: 'abcdefghij0123', name: 'Rohit' } }] },
        { id: freshId(), type: 'divider' },
      ]),
    );
  return blocks;
}
const container = (id: string, text?: string) =>
  N.blockContainer.create({ id }, N.paragraph.create(null, text ? S.text(text) : null));
const mention = () => N.mention.create({ memberId: 'abcdefghij0123', name: pick(['Rohit', 'Priya']) });

type Action = (tr: Transform) => void;
const actions: [string, Action][] = [
  ['insertText', (tr) => void tr.insert(textPos(tr.doc), S.text(pick(texts), rand() < 0.3 ? [pick(markChoices())] : null))],
  ['insertText', (tr) => void tr.insert(textPos(tr.doc), S.text(pick(texts)))],
  ['delete', (tr) => void tr.delete(...range(tr.doc))],
  ['delete', (tr) => void tr.delete(...range(tr.doc))],
  ['deleteRange', (tr) => void tr.deleteRange(...range(tr.doc))],
  ['replaceWith', (tr) => void tr.replaceWith(...range(tr.doc), S.text(pick(texts)))],
  ['insertMention', (tr) => void tr.insert(textPos(tr.doc), mention())],
  ['insertHardBreak', (tr) => void tr.insert(textPos(tr.doc), N.hardBreak.create())],
  [
    'mentionAndMark',
    (tr) => {
      const pos = textPos(tr.doc);
      tr.insert(pos, mention());
      tr.addNodeMark(pos, pick(markChoices()));
    },
  ],
  [
    'insertBlock',
    (tr) => {
      const g = pick(nodePositions(tr.doc, (n) => n.type === N.blockGroup));
      const group = tr.doc.nodeAt(g)!;
      let pos = g + 1;
      for (let i = int(0, group.childCount); i > 0; i--) pos += group.child(i - 1).nodeSize;
      tr.insert(pos, container(rand() < 0.8 ? freshId() : existingId(tr.doc), pick(['', 'new block'])));
    },
  ],
  [
    'replacePage',
    (tr) => {
      // As hub/convex/documentEditing.test.ts and documentTyping.test.ts write a page.
      const incoming = blocksNode(randomBlocks());
      tr.replaceWith(1, 1 + tr.doc.firstChild!.content.size, incoming.firstChild!.content);
    },
  ],
  [
    'replaceDoc',
    (tr) => {
      // As hub/convex/docMentions.test.ts writes a page.
      const incoming = blocksNode(randomBlocks());
      tr.replaceWith(0, tr.doc.content.size, incoming.content);
    },
  ],
  [
    'paste',
    (tr) => {
      const src = pick(docs);
      const [a, b] = range(src);
      tr.replace(...range(tr.doc), src.slice(a, b));
    },
  ],
  [
    'pasteSelf',
    (tr) => {
      const [a, b] = range(tr.doc);
      tr.replace(...range(tr.doc), tr.doc.slice(a, b));
    },
  ],
  [
    'replaceRange',
    (tr) => {
      const src = pick(docs);
      const [a, b] = range(src);
      tr.replaceRange(...range(tr.doc), src.slice(a, b));
    },
  ],
  ['replaceRangeWith', (tr) => void tr.replaceRangeWith(...range(tr.doc), rand() < 0.5 ? mention() : container(freshId(), 'x'))],
  [
    'split',
    (tr) => {
      const depth = pick([1, 2, 2, 3]);
      const typesAfter =
        depth >= 2 && rand() < 0.7 ? [{ type: N.blockContainer, attrs: { id: freshId() } }, ...Array(depth - 1).fill(null)] : undefined;
      tr.split(textPos(tr.doc), depth, typesAfter);
    },
  ],
  [
    'join',
    (tr) => {
      const pos = int(0, tr.doc.content.size);
      const at = canJoin(tr.doc, pos) ? pos : joinPoint(tr.doc, pos, pick([-1, 1]));
      if (at != null) tr.join(at, pick([1, 1, 2]));
    },
  ],
  [
    'lift',
    (tr) => {
      const [a, b] = range(tr.doc);
      const r = tr.doc.resolve(a).blockRange(tr.doc.resolve(b));
      const target = r && liftTarget(r);
      if (r && target != null) tr.lift(r, target);
    },
  ],
  [
    'wrap',
    (tr) => {
      const [a, b] = range(tr.doc);
      const r = tr.doc.resolve(a).blockRange(tr.doc.resolve(b));
      const wrapping = r && findWrapping(r, pick([N.blockGroup, N.blockContainer, N.paragraph, N.tableCell]));
      if (r && wrapping) tr.wrap(r, wrapping);
    },
  ],
  [
    'setBlockType',
    (tr) => void tr.setBlockType(...range(tr.doc), pick(textblockTypes), pick([null, { level: 2 }, { textAlignment: 'center' }])),
  ],
  [
    'setNodeMarkup',
    (tr) =>
      void tr.setNodeMarkup(
        pick(nodePositions(tr.doc)),
        rand() < 0.5 ? null : pick(blockTypes),
        pick([null, { textColor: 'red' }, { level: 3 }, { id: freshId() }]),
        rand() < 0.2 ? [pick(markChoices())] : undefined,
      ),
  ],
  ['setNodeAttribute', (tr) => void tr.setNodeAttribute(pick(nodePositions(tr.doc)), pick(attrNames), randomValue(tr.doc))],
  ['setNodeAttribute', (tr) => void tr.setNodeAttribute(pick(nodePositions(tr.doc, (n) => !n.isText)), pick(attrNames), randomValue(tr.doc))],
  ['setDocAttribute', (tr) => void tr.setDocAttribute(pick(['x', 'id', 'constructor']), randomValue(tr.doc))],
  ['addMark', (tr) => void tr.addMark(...range(tr.doc), pick(markChoices()))],
  ['addMark', (tr) => void tr.addMark(...range(tr.doc), pick(markChoices()))],
  ['removeMark', (tr) => void tr.removeMark(...range(tr.doc), pick([pick(markChoices()), pick(markChoices()).type, null]))],
  ['addNodeMark', (tr) => void tr.addNodeMark(pick(nodePositions(tr.doc, (n) => !n.isText)), pick(markChoices()))],
  [
    'removeNodeMark',
    (tr) => {
      const at = nodePositions(tr.doc, (n) => n.marks.length > 0 && !n.isText);
      const pos = at.length ? pick(at) : pick(nodePositions(tr.doc));
      const mark = pick(markChoices());
      tr.removeNodeMark(pos, rand() < 0.5 ? mark : mark.type);
    },
  ],
];

function helperSteps(doc: number, calls: number) {
  const tr = new Transform(docs[doc]);
  const used: string[] = [];
  for (let j = 0; j < calls; j++) {
    const [name, act] = pick(actions);
    const before = tr.steps.length;
    try {
      act(tr);
    } catch {
      // A helper call that throws is skipped; any steps it made before throwing stay.
    }
    if (tr.steps.length > before) used.push(name);
  }
  return { used, steps: tr.steps.map((s) => JSON.stringify(s.toJSON())) };
}

// 1. Today's Transform helpers at random positions.
const made: { doc: number; steps: string[] }[] = [];
for (let i = 0; made.length < 1700; i++) {
  const doc = docIndex();
  const { used, steps } = helperSteps(doc, pick([1, 1, 1, 2, 2, 3, 4, 6]));
  if (!steps.length) continue;
  made.push({ doc, steps });
  record(`helpers #${made.length}: ${used.join(', ')}`, doc, steps);
}

// 2. Those steps changed at random.
const numericFields = ['from', 'to', 'gapFrom', 'gapTo', 'insert', 'pos'];
type Mutation = [string, (steps: any[], i: number, doc: Node) => void];
const mutations: Mutation[] = [
  [
    'nudge a number',
    (steps, i) => {
      const fields = numericFields.filter((f) => typeof steps[i][f] === 'number');
      if (fields.length) steps[i][pick(fields)] += pick([-2, -1, 1, 2]);
    },
  ],
  [
    'nudge a number',
    (steps, i) => {
      const fields = numericFields.filter((f) => typeof steps[i][f] === 'number');
      if (fields.length) steps[i][pick(fields)] += pick([-1, 1]);
    },
  ],
  [
    'odd number',
    (steps, i) => {
      const fields = numericFields.filter((f) => f in steps[i]);
      if (fields.length) steps[i][pick(fields)] = pick<unknown>([0.5, steps[i][fields[0]] + 0.5, -1, -0, 1e20, 2 ** 53, '3', null, true, [1]]);
    },
  ],
  [
    'swap from and to',
    (steps, i) => {
      if ('from' in steps[i]) [steps[i].from, steps[i].to] = [steps[i].to, steps[i].from];
    },
  ],
  [
    'open depths',
    (steps, i) => {
      if (steps[i].slice) {
        steps[i].slice.openStart = pick<unknown>([0, 1, 2, 3, 4, 6, -1, -2, 0.5, '1', null, undefined]);
        steps[i].slice.openEnd = pick<unknown>([steps[i].slice.openStart, 0, 1, 2, 3, -1, 1.5]);
      }
    },
  ],
  [
    'open depth',
    (steps, i) => {
      if (steps[i].slice) {
        const key = pick(['openStart', 'openEnd']);
        steps[i].slice[key] = (steps[i].slice[key] ?? 0) + pick([-1, 1, 2]);
      }
    },
  ],
  [
    'drop a field',
    (steps, i) => {
      const keys = Object.keys(steps[i]);
      delete steps[i][pick(keys)];
    },
  ],
  [
    'other step type',
    (steps, i) => {
      steps[i].stepType = pick<unknown>(['replace', 'replaceAround', 'addMark', 'removeMark', 'addNodeMark', 'removeNodeMark', 'attr', 'docAttr', 'nope', ['replace'], 7]);
    },
  ],
  [
    'structure',
    (steps, i) => {
      steps[i].structure = pick<unknown>([true, 1, 'yes', false]);
    },
  ],
  [
    'node type in slice',
    (steps, i) => {
      const nodes: any[] = [];
      const walk = (v: any) => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') {
          if (typeof v.type === 'string' && v.type !== 'text' && !('stepType' in v)) nodes.push(v);
          Object.values(v).forEach(walk);
        }
      };
      walk(steps[i].slice);
      if (nodes.length) pick(nodes).type = pick<unknown>(['paragraph', 'blockContainer', 'blockGroup', 'heading', 'tableCell', 'divider', 'nope', ['paragraph']]);
    },
  ],
  [
    'mark',
    (steps, i) => {
      if (steps[i].mark) steps[i].mark = pick<unknown>([{ type: 'nope' }, { type: ['bold'] }, { type: 'link', attrs: { href: 5 } }, { type: 'textColor', attrs: 'red' }, null, 'bold', { type: 'code' }]);
    },
  ],
  [
    'attr value',
    (steps, i, doc) => {
      if ('attr' in steps[i]) steps[i].value = randomValue(doc);
    },
  ],
  ['twice', (steps, i) => void steps.splice(i, 0, structuredClone(steps[i]))],
  ['drop a step', (steps, i) => void (steps.length > 1 && steps.splice(i, 1))],
  ['reverse', (steps) => void steps.reverse()],
];
for (let i = 0; i < 1300; i++) {
  const { doc, steps } = pick(made);
  const parsed = steps.map((s) => JSON.parse(s));
  const at = int(0, parsed.length - 1);
  const [what, mutate] = pick(mutations);
  mutate(parsed, at, docs[doc]);
  record(`mutated #${i + 1}: ${what}`, doc, parsed.map((s) => JSON.stringify(s)));
}

// 3. Raw steps at random positions, with slices cut from the corpus.
function randomSlice(doc: Node) {
  const src = rand() < 0.5 ? doc : pick(docs);
  const [a, b] = range(src);
  const slice: any = src.slice(a, b).toJSON() ?? {};
  if (rand() < 0.35) {
    slice.openStart = int(-1, 4);
    slice.openEnd = rand() < 0.5 ? slice.openStart : int(-1, 4);
  }
  return slice;
}
for (let i = 0; i < 700; i++) {
  const d = docIndex();
  const doc = docs[d];
  const p = () => (rand() < 0.9 ? textPos(doc) : int(-1, doc.content.size + 1));
  let step: any;
  if (rand() < 0.5) {
    step = { stepType: 'replace', from: p(), to: p(), slice: randomSlice(doc) };
    if (rand() < 0.1) step.structure = true;
  } else {
    const at = [p(), p(), p(), p()];
    if (rand() < 0.8) at.sort((x, y) => x - y);
    const slice =
      rand() < 0.5
        ? { content: [{ type: 'blockContainer', attrs: { id: freshId() }, content: [{ type: 'paragraph' }] }], openStart: 0, openEnd: 0 }
        : randomSlice(doc);
    step = { stepType: 'replaceAround', from: at[0], gapFrom: at[1], gapTo: at[2], to: at[3], insert: int(-1, 4), slice };
    if (rand() < 0.1) step.structure = true;
  }
  record(`raw #${i + 1}: ${step.stepType}`, d, [JSON.stringify(step)]);
}

// 4. Broken and hostile steps, written out.
const plain = documents.findIndex((d) => d.name === 'plain text');
const wide = documents.findIndex((d) => d.name === 'wide characters');
const nested = documents.findIndex((d) => d.name === 'nesting');
const mentionDoc = documents.findIndex((d) => d.name === 'mention');
const j = (v: unknown) => JSON.stringify(v);
const hello = textRanges(docs[plain])[0]; // "Hello world"
const para = (text?: string) => ({ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) });
const block = (id: string, text?: string) => ({ type: 'blockContainer', attrs: { id }, content: [para(text)] });
const insertBlocks = (blocks: unknown[]) => ({ stepType: 'replace', from: 1, to: 1, slice: { content: blocks } });
const at = hello[0];

const hostile: [string, number, unknown[]][] = [
  // JSON that does not parse, or is not a step.
  ['not json', plain, ['{']],
  ['empty string', plain, ['']],
  ['trailing comma', plain, ['{"stepType":"replace","from":1,"to":1,}']],
  ['NaN literal', plain, ['{"stepType":"replace","from":NaN,"to":1}']],
  ['hex number', plain, ['{"stepType":"replace","from":0x1,"to":1}']],
  ['byte order mark', plain, ['﻿{"stepType":"docAttr","attr":"x"}']],
  ['surrounding whitespace', plain, [' \n\t{"stepType":"docAttr","attr":"x"}\r\n ']],
  ['null', plain, ['null']],
  ['number', plain, ['5']],
  ['string', plain, ['"replace"']],
  ['array', plain, ['[]']],
  ['object without a step type', plain, ['{}']],
  ['duplicate keys', plain, ['{"stepType":"docAttr","attr":5,"attr":"x"}']],
  // Unknown step types.
  ['unknown step type', plain, [j({ stepType: 'nope', from: 1, to: 1 })]],
  ['empty step type', plain, [j({ stepType: '', from: 1, to: 1 })]],
  ['capitalised step type', plain, [j({ stepType: 'Replace', from: at, to: at })]],
  ['inherited step type', plain, [j({ stepType: 'constructor' })]],
  ['proto step type', plain, ['{"stepType":"__proto__"}']],
  ['step type as an array', plain, [j({ stepType: ['replace'], from: at, to: at + 5 })]],
  ['step type as a nested array', plain, [j({ stepType: [['docAttr']], attr: 'x' })]],
  ['step type as a number', plain, [j({ stepType: 1 })]],
  // Positions.
  ['position as a string', plain, [j({ stepType: 'replace', from: String(at), to: at })]],
  ['position missing', plain, [j({ stepType: 'replace', to: at })]],
  ['position null', plain, [j({ stepType: 'replace', from: null, to: at })]],
  ['negative position', plain, [j({ stepType: 'replace', from: -1, to: at })]],
  ['negative zero', plain, ['{"stepType":"replace","from":-0,"to":' + (at + 5) + '}']],
  ['position past the end', plain, [j({ stepType: 'replace', from: at, to: 1000 })]],
  ['position at the end', plain, [j({ stepType: 'replace', from: docs[plain].content.size, to: docs[plain].content.size })]],
  ['huge position', plain, [j({ stepType: 'replace', from: 1e300, to: 1e300 })]],
  ['infinite position', plain, ['{"stepType":"replace","from":1e400,"to":1}']],
  ['fractional position in text', plain, [j({ stepType: 'replace', from: at + 1.5, to: at + 3.5 })]],
  ['fractional position between blocks', plain, [j({ stepType: 'replace', from: 1.5, to: 1.5 })]],
  ['fractional insert in text', plain, [j({ stepType: 'replace', from: at + 2.5, to: at + 2.5, slice: { content: [{ type: 'text', text: 'X' }] } })]],
  ['fractional mark range', plain, [j({ stepType: 'addMark', from: at + 0.5, to: at + 4.5, mark: { type: 'bold' } })]],
  ['fractional attr position', plain, [j({ stepType: 'attr', pos: 0.5, attr: 'textColor', value: 'red' })]],
  ['safe integer limit', plain, [j({ stepType: 'replace', from: 2 ** 53, to: 2 ** 53 })]],
  ['from after to deletes nothing and copies', plain, [j({ stepType: 'replace', from: at + 5, to: at + 2 })]],
  ['from after to across blocks', nested, [j({ stepType: 'replace', from: 20, to: 6 })]],
  ['mark from after to', plain, [j({ stepType: 'addMark', from: at + 6, to: at + 1, mark: { type: 'bold' } })]],
  ['remove mark from after to', plain, [j({ stepType: 'removeMark', from: at + 6, to: at + 1, mark: { type: 'bold' } })]],
  // Slices the schema refuses.
  ['unknown node in slice', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'nope' }] } })]],
  ['node type as an array', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: ['blockContainer'], attrs: { id: 'arr' }, content: [para('a')] }] } })]],
  ['text type as an array', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: ['text'], text: 'arr' }] } })]],
  ['text without text', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text' }] } })]],
  ['empty text', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: '' }] } })]],
  ['text as a number', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 5 }] } })]],
  ['unknown mark in slice', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: [{ type: 'nope' }] }] } })]],
  ['mark type as an array', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: [{ type: ['bold'] }] }] } })]],
  ['marks not an array', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: { type: 'bold' } }] } })]],
  ['marks empty', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: 0 }] } })]],
  ['code and link marks together', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: [{ type: 'code' }, { type: 'link', attrs: { href: 'h' } }] }] } })]],
  ['marks out of order', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: [{ type: 'italic' }, { type: 'bold' }] }] } })]],
  ['same mark twice', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x', marks: [{ type: 'bold' }, { type: 'bold' }] }] } })]],
  ['content not an array', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: { type: 'text', text: 'x' } } })]],
  ['content holds null', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [null] } })]],
  ['content holds a number', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [5] } })]],
  ['slice as a string', plain, [j({ stepType: 'replace', from: at, to: at + 5, slice: 'abc' })]],
  ['slice as an array', plain, [j({ stepType: 'replace', from: at, to: at + 5, slice: [1, 2] })]],
  ['slice null', plain, [j({ stepType: 'replace', from: at, to: at + 5, slice: null })]],
  ['paragraph in paragraph', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [para('x')] } })]],
  ['text in a block group', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'text', text: 'x' }] } })]],
  ['attrs as a string', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'blockContainer', attrs: 'id', content: [para()] }] } })]],
  ['attrs as zero', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'blockContainer', attrs: 0, content: [para()] }] } })]],
  ['unknown attrs are dropped', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'blockContainer', attrs: { id: 'k1', colour: 'red' }, content: [para()] }] } })]],
  ['marks on a block', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [{ type: 'blockContainer', attrs: { id: 'k2' }, content: [para()], marks: [{ type: 'bold' }] }] } })]],
  // Open depths.
  ['open depth larger than the slice', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x' }], openStart: 2, openEnd: 2 } })]],
  ['open depth deeper than the position', plain, [j({ stepType: 'replace', from: 1, to: 1, slice: { content: [block('o1', 'x')], openStart: 3, openEnd: 3 } })]],
  ['inconsistent open depths', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [para('x')], openStart: 1, openEnd: 0 } })]],
  ['open depth as a string', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [para('x')], openStart: '1', openEnd: 1 } })]],
  ['open depth true', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [para('x')], openStart: true, openEnd: true } })]],
  ['open depth null', plain, [j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'x' }], openStart: null, openEnd: null } })]],
  ['fractional open depths, empty slice', plain, [j({ stepType: 'replace', from: at + 1, to: at + 3, slice: { openStart: 0.5, openEnd: 0.5 } })]],
  ['fractional open depths', plain, [j({ stepType: 'replace', from: at + 1, to: at + 3, slice: { content: [para('x')], openStart: 1.5, openEnd: 1.5 } })]],
  ['negative open depths, empty slice', plain, [j({ stepType: 'replace', from: at + 1, to: at + 3, slice: { openStart: -1, openEnd: -1 } })]],
  ['negative open depths', plain, [j({ stepType: 'replace', from: at + 1, to: at + 3, slice: { content: [{ type: 'text', text: 'x' }], openStart: -1, openEnd: -1 } })]],
  ['negative open end', nested, [j({ stepType: 'replace', from: 4, to: 3, slice: { content: [{ type: 'text', text: 'x' }], openStart: 0, openEnd: -1 } })]],
  ['huge negative open depths', plain, [j({ stepType: 'replace', from: at + 1, to: at + 3, slice: { openStart: -1e300, openEnd: -1e300 } })]],
  // ReplaceAroundStep with a bad gap or insert.
  ['gap before from', plain, [j({ stepType: 'replaceAround', from: 2, to: 16, gapFrom: 1, gapTo: 15, insert: 1, slice: { content: [block('g1')], openStart: 0, openEnd: 0 } })]],
  ['gap after to', plain, [j({ stepType: 'replaceAround', from: 1, to: 14, gapFrom: 2, gapTo: 15, insert: 1, slice: { content: [block('g2')] } })]],
  ['gap backwards', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: 14, gapTo: 2, insert: 1, slice: { content: [block('g3')] } })]],
  ['gap not flat', nested, [j({ stepType: 'replaceAround', from: 1, to: 30, gapFrom: 4, gapTo: 20, insert: 1, slice: { content: [block('g4')] } })]],
  ['insert past the slice', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: 1, gapTo: 15, insert: 99, slice: { content: [{ type: 'blockGroup', content: [] }] } })]],
  ['insert negative', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: 1, gapTo: 15, insert: -1, slice: { content: [{ type: 'blockGroup' }], openStart: 1 } })]],
  ['insert inside text', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: 1, gapTo: 15, insert: 3, slice: { content: [block('g5', 'abc')] } })]],
  ['insert fractional', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: 1, gapTo: 15, insert: 0.5, slice: { content: [{ type: 'blockGroup' }] } })]],
  ['gap as a string', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: '1', gapTo: 15, insert: 1, slice: { content: [{ type: 'blockGroup' }] } })]],
  ['insert missing', plain, [j({ stepType: 'replaceAround', from: 1, to: 15, gapFrom: 1, gapTo: 15, slice: { content: [{ type: 'blockGroup' }] } })]],
  ['empty gap anywhere', plain, [j({ stepType: 'replaceAround', from: at, to: at, gapFrom: -5, gapTo: -5, insert: 0, slice: { content: [{ type: 'text', text: 'g' }] } })]],
  ['structure over content', plain, [j({ stepType: 'replaceAround', from: at, to: at + 4, gapFrom: at + 1, gapTo: at + 3, insert: 0, slice: {}, structure: true })]],
  ['structure replace over content', plain, [j({ stepType: 'replace', from: at, to: at + 4, structure: true })]],
  ['structure replace over nothing', plain, [j({ stepType: 'replace', from: at, to: at, structure: true, slice: { content: [{ type: 'text', text: 's' }] } })]],
  // Marks.
  ['mark missing', plain, [j({ stepType: 'addMark', from: at, to: at + 3 })]],
  ['unknown mark', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: { type: 'nope' } })]],
  ['mark as a string', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: 'bold' })]],
  ['mark type as an array', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: { type: ['bold'] } })]],
  ['link with odd attrs', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: { type: 'link', attrs: { href: 5, target: '_blank' } } })]],
  ['link without attrs', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: { type: 'link' } })]],
  ['colour with attrs as a string', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: { type: 'textColor', attrs: 'red' } })]],
  ['colour with an object', plain, [j({ stepType: 'addMark', from: at, to: at + 3, mark: { type: 'textColor', attrs: { stringValue: { b: 1, a: 2 } } } })]],
  ['code over a link', plain, [j({ stepType: 'addMark', from: at, to: at + 5, mark: { type: 'link', attrs: { href: 'h' } } }), j({ stepType: 'addMark', from: at + 2, to: at + 8, mark: { type: 'code' } })]],
  ['mark on the whole document', plain, [j({ stepType: 'addMark', from: 0, to: docs[plain].content.size, mark: { type: 'italic' } })]],
  ['remove a mark that is not there', plain, [j({ stepType: 'removeMark', from: 0, to: docs[plain].content.size, mark: { type: 'bold' } })]],
  ['node mark on a paragraph', plain, [j({ stepType: 'addNodeMark', pos: 2, mark: { type: 'bold' } })]],
  ['node mark on text', plain, [j({ stepType: 'addNodeMark', pos: at, mark: { type: 'bold' } })]],
  ['node mark past the end', plain, [j({ stepType: 'addNodeMark', pos: docs[plain].content.size, mark: { type: 'bold' } })]],
  ['node mark on a mention', mentionDoc, [j({ stepType: 'addNodeMark', pos: textRanges(docs[mentionDoc])[0][0] + 4, mark: { type: 'bold' } })]],
  ['node mark removed from a mention', mentionDoc, [j({ stepType: 'removeNodeMark', pos: textRanges(docs[mentionDoc])[0][0] + 4, mark: { type: 'bold' } })]],
  ['node mark position as a string', plain, [j({ stepType: 'addNodeMark', pos: '2', mark: { type: 'bold' } })]],
  // Attributes.
  ['attr on text', plain, [j({ stepType: 'attr', pos: at, attr: 'textColor', value: 'red' })]],
  ['attr past the end', plain, [j({ stepType: 'attr', pos: docs[plain].content.size, attr: 'textColor', value: 'red' })]],
  ['attr name not a string', plain, [j({ stepType: 'attr', pos: 2, attr: 5, value: 'red' })]],
  ['attr unknown name', plain, [j({ stepType: 'attr', pos: 2, attr: 'colour', value: 'red' })]],
  ['attr proto', plain, ['{"stepType":"attr","pos":2,"attr":"__proto__","value":{"textColor":"red"}}']],
  ['attr value missing', plain, [j({ stepType: 'attr', pos: 2, attr: 'textColor' }), j({ stepType: 'attr', pos: 1, attr: 'id' })]],
  ['attr value null', plain, [j({ stepType: 'attr', pos: 2, attr: 'textColor', value: null })]],
  ['attr numbers as JavaScript writes them', plain, [
    j({ stepType: 'attr', pos: 2, attr: 'textColor', value: [1e21, 1.5, 0.1, 1e-7, 123456789012345680000, 5e-324, 1.7976931348623157e308, 2 ** 53 + 2, -1e-7, 100, 0.000001, 1e300, 25e20] }),
  ]],
  ['attr big integers', plain, ['{"stepType":"attr","pos":2,"attr":"textColor","value":[12345678901234567890,-9007199254740993,1.0,-0,1E2,0.5e1]}']],
  ['attr object in key order', plain, [j({ stepType: 'attr', pos: 2, attr: 'textAlignment', value: { a: 1, b: { c: [null, true] } } })]],
  ['attr object out of key order', plain, [j({ stepType: 'attr', pos: 2, attr: 'textAlignment', value: { b: 1, a: 2, 10: 3, 9: 4 } })]],
  ['attr control characters', plain, [j({ stepType: 'attr', pos: 2, attr: 'textColor', value: '\u0000\u0008\u001f\u007f "\\/' })]],
  ['attr half a surrogate pair', plain, ['{"stepType":"attr","pos":2,"attr":"textColor","value":"\\ud800"}']],
  ['attr surrogate pair written as escapes', plain, ['{"stepType":"attr","pos":2,"attr":"textColor","value":"\\ud83d\\ude00"}']],
  ['attr infinite', plain, ['{"stepType":"attr","pos":2,"attr":"textColor","value":1e400}']],
  ['attr id duplicated', nested, [j({ stepType: 'attr', pos: 1, attr: 'id', value: existingId(docs[nested]) })]],
  ['attr id empty', plain, [j({ stepType: 'attr', pos: 1, attr: 'id', value: '' })]],
  ['attr id a number', plain, [j({ stepType: 'attr', pos: 1, attr: 'id', value: 5 })]],
  ['attr id 200 long', plain, [j({ stepType: 'attr', pos: 1, attr: 'id', value: 'i'.repeat(200) })]],
  ['attr id 201 long', plain, [j({ stepType: 'attr', pos: 1, attr: 'id', value: 'i'.repeat(201) })]],
  ['attr id 200 units of emoji', plain, [j({ stepType: 'attr', pos: 1, attr: 'id', value: '😀'.repeat(100) })]],
  ['attr id 201 units of emoji', plain, [j({ stepType: 'attr', pos: 1, attr: 'id', value: 'a' + '😀'.repeat(100) })]],
  ['attr on the block group', plain, [j({ stepType: 'attr', pos: 0, attr: 'id', value: 'x' })]],
  ['doc attr', plain, [j({ stepType: 'docAttr', attr: 'x', value: 1 })]],
  ['doc attr name not a string', plain, [j({ stepType: 'docAttr', attr: ['x'] })]],
  // Structure checkDocument refuses.
  ['duplicate block id', plain, [j(insertBlocks([block(existingId(docs[plain]), 'dup')]))]],
  ['two new blocks share an id', plain, [j(insertBlocks([block('same', 'a'), block('same', 'b')]))]],
  ['block without an id', plain, [j(insertBlocks([{ type: 'blockContainer', content: [para('no id')] }]))]],
  ['block with a new id', plain, [j(insertBlocks([block('fresh-1', 'new')]))]],
  ['two block groups', plain, [j({ stepType: 'replace', from: docs[plain].content.size, to: docs[plain].content.size, slice: { content: [{ type: 'blockGroup', content: [block('two')] }] } })]],
  ['empty document', plain, [j({ stepType: 'replace', from: 0, to: docs[plain].content.size })]],
  ['empty block group', plain, [j({ stepType: 'replace', from: 1, to: docs[plain].content.size - 1 })]],
  ['10,001 blocks', plain, [j(insertBlocks(Array.from({ length: 10000 }, (_, i) => block(`m${i}`))))]],
  ['half a surrogate pair cut off', wide, [j({ stepType: 'replace', from: textRanges(docs[wide])[0][0] + 7, to: textRanges(docs[wide])[0][0] + 9 })]],
  ['a surrogate pair cut and joined again', wide, [j({ stepType: 'replace', from: textRanges(docs[wide])[0][0] + 7, to: textRanges(docs[wide])[0][0] + 7 })]],
  ['half a surrogate pair inserted', plain, ['{"stepType":"replace","from":' + at + ',"to":' + at + ',"slice":{"content":[{"type":"text","text":"\\ud83d"}]}}']],
  ['half a surrogate pair in an unused field', plain, ['{"stepType":"docAttr","attr":"x","note":"\\udc00"}']],
  ['two halves inserted as one pair', plain, [
    '{"stepType":"replace","from":' + at + ',"to":' + at + ',"slice":{"content":[{"type":"text","text":"\\ud83d"}]}}',
    '{"stepType":"replace","from":' + (at + 1) + ',"to":' + (at + 1) + ',"slice":{"content":[{"type":"text","text":"\\ude00"}]}}',
  ]],
  ['no steps', plain, []],
];
for (const [name, doc, steps] of hostile) record(name, doc, steps as string[]);

// Content that nests deep: a chain of blocks, each in the one before.
function chain(levels: number, id: string): any {
  let inner: any = block(`${id}-${levels}`, 'deep');
  for (let i = levels - 1; i >= 1; i--)
    inner = { type: 'blockContainer', attrs: { id: `${id}-${i}` }, content: [para(), { type: 'blockGroup', content: [inner] }] };
  return inner;
}
record('a chain 100 blocks deep', plain, [j(insertBlocks([chain(100, 'c')]))]);
record('a chain 300 blocks deep', plain, [j(insertBlocks([chain(300, 'c')]))]);
{
  // Chains of 100 blocks put each inside the last, past MAX_NESTING levels, and the last taken off again.
  const steps: string[] = [];
  let doc = docs[plain];
  let deepest = 1;
  for (let k = 0; k < 3; k++) {
    const step = { stepType: 'replace', from: deepest, to: deepest, slice: { content: [chain(100, `d${k}`)] } };
    steps.push(j(step));
    doc = Step.fromJSON(S, step).apply(doc).doc!;
    doc.descendants((n, p) => {
      if (n.type === N.blockGroup) deepest = p + 1;
    });
  }
  record('three chains each inside the last', plain, steps);
  let top = 0;
  doc.descendants((n, p) => {
    if (n.type === N.blockContainer && n.attrs.id === 'd2-1') top = p;
  });
  record('three chains, the last taken off again', plain, [
    ...steps,
    j({ stepType: 'replace', from: top, to: top + doc.nodeAt(top)!.nodeSize }),
  ]);
}

// A range that ends before it starts copies what is between: each step doubles "Hello world".
const doubling = (times: number) =>
  Array.from({ length: times }, (_, k) => j({ stepType: 'replace', from: at + 11 * 2 ** k, to: at }));
const dropText = (times: number) => j({ stepType: 'replace', from: at, to: at + 11 * 2 ** times });
record('text doubled 12 times', plain, doubling(12));
record('text doubled 14 times, then taken off', plain, [...doubling(14), dropText(14)]);
record('text doubled 18 times, then taken off', plain, [...doubling(18), dropText(18)]);
record('text doubled 19 times, then taken off', plain, [...doubling(19), dropText(19)]);
record('text doubled 20 times', plain, doubling(20));

// The size limits, counted in UTF-16 units as JavaScript counts a string.
const docAttr = (fill: string, fillTimes: number, times: number): Run => ({
  prefix: '{"stepType":"docAttr","attr":"x","value":"',
  fill,
  fillTimes,
  suffix: '"}',
  times,
});
const frame = '{"stepType":"docAttr","attr":"x","value":""}'.length; // 44
record('1000 steps', plain, null, [docAttr('', 0, 1000)]);
record('1001 steps', plain, null, [docAttr('', 0, 1001)]);
record('2,000,000 units of steps', plain, null, [docAttr('😀', (1_000_000 - frame) / 2, 1), docAttr('a', 1_000_000 - frame, 1)]);
record('2,000,001 units of steps', plain, null, [docAttr('😀', (1_000_000 - frame) / 2, 1), docAttr('a', 1_000_001 - frame, 1)]);
record('2,000,001 units, one step broken', plain, null, [docAttr('a', 2_000_001 - frame, 1)]);
record('1001 steps, all broken', plain, null, [{ prefix: '{', fill: '', fillTimes: 0, suffix: '', times: 1001 }]);
record('1000 typing steps', plain, null, [
  { prefix: j({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text: 'k' }] } }), fill: '', fillTimes: 0, suffix: '', times: 1000 },
]);

// Today's hub tests that submit steps (all of them run on a database, so only their steps are kept).
for (const [i, d] of documents.entries()) {
  const doc = docs[i];
  const first = doc.firstChild!.firstChild!.attrs.id;
  // documentEditing.test.ts replacement(): the first block's id, with new text.
  const incoming = blocksNode([{ id: first, type: 'paragraph', content: [{ type: 'text', text: 'Human edited the live page', styles: {} }] }]);
  const tr = new Transform(doc).replaceWith(1, 1 + doc.firstChild!.content.size, incoming.firstChild!.content);
  record(`hub replacement of ${d.name}`, i, tr.steps.map((s) => JSON.stringify(s.toJSON())));
}
{
  // documentTyping.test.ts: one keystroke batch after another, each the page's whole text.
  const steps: string[] = [];
  let doc = docs[plain];
  for (const text of ['H', 'He', 'Hel', 'Hell', 'Hello']) {
    const incoming = blocksNode([{ id: 'typed', type: 'paragraph', content: text }]);
    const tr = new Transform(doc).replaceWith(1, 1 + doc.firstChild!.content.size, incoming.firstChild!.content);
    steps.push(...tr.steps.map((s) => JSON.stringify(s.toJSON())));
    doc = tr.doc;
  }
  record('hub typing batches', plain, steps);
  // docMentions.test.ts: the whole document replaced, naming someone.
  const incoming = blocksNode([
    { id: 'm1', type: 'paragraph', content: [{ type: 'text', text: 'Ask ', styles: {} }, { type: 'mention', props: { memberId: 'abcdefghij0123', name: 'Priya' } }] },
  ]);
  const tr = new Transform(docs[plain]).replaceWith(0, docs[plain].content.size, incoming.content);
  record('hub mention write', plain, tr.steps.map((s) => JSON.stringify(s.toJSON())));
}

// Every string must survive serde_json, which refuses half a surrogate pair even when escaped.
const output = { documents, cases };
if (illFormed(output)) throw new Error('a lone surrogate would reach the fixture file');
process.stdout.write(JSON.stringify(output) + '\n');
const tally: Record<string, number> = {};
for (const c of cases) {
  const kind = c.name.split(/ #|:/)[0];
  const key = `${c.name.startsWith('helpers') || c.name.startsWith('mutated') || c.name.startsWith('raw') ? kind : 'written'} ${c.result !== undefined ? (c.deviation ? 'accepted, deviation' : 'accepted') : c.error}`;
  tally[key] = (tally[key] ?? 0) + 1;
}
for (const c of cases) for (const k of c.deviation ?? []) tally[`deviation ${k}`] = (tally[`deviation ${k}`] ?? 0) + 1;
process.stderr.write(`${cases.length} cases\n${JSON.stringify(tally, null, 1)}\n`);
