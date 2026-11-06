// Runs today's document code (hub/convex/lib/document.ts, on BlockNote and y-prosemirror) over a
// corpus of documents and writes what it gives, for krnl-docs to match:
//   ./node_modules/.bin/tsx gen-fixtures.ts > ../../crates/krnl-docs/tests/fixtures/documents.json
// Every block carries an id: BlockNote makes up random ones otherwise.
import * as Y from 'yjs';
import { prosemirrorToYDoc } from 'y-prosemirror';
import {
  blocksNode,
  documentBlocks,
  documentMarkdown,
  documentSchema,
  parseDocument,
} from '../../../hub/convex/lib/document';
import { markdownToBlocks } from '../../../hub/convex/lib/blocknote';
import { dumpFragment } from './ydump';

const FRAGMENT = 'document-store';
const t = (text: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text, styles });
const p = (id: string, content: unknown, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'paragraph',
  content,
  ...extra,
});

const corpus: Record<string, unknown[]> = {
  empty: [],
  'empty paragraph': [p('a', [])],
  'plain text': [p('a', 'Hello world')],
  styles: [
    p('a', [
      t('bold ', { bold: true }),
      t('italic ', { italic: true }),
      t('under ', { underline: true }),
      t('strike ', { strike: true }),
      t('code', { code: true }),
      t(' red', { textColor: 'red' }),
      t(' on blue', { backgroundColor: 'blue', bold: true, italic: true }),
      t(' plain'),
    ]),
  ],
  'adjacent same styles join': [p('a', [t('one ', { bold: true }), t('two', { bold: true })])],
  links: [
    p('a', [
      t('see '),
      { type: 'link', href: 'https://example.com/a_b', content: [t('the '), t('site', { bold: true })] },
      { type: 'link', href: 'https://example.com/plain', content: 'plain link' },
      t(' after'),
    ]),
  ],
  mention: [
    p('a', [
      t('ask '),
      { type: 'mention', props: { memberId: 'abcdefghij0123', name: 'Rohit' } },
      t(' today'),
    ]),
  ],
  'line breaks': [p('a', 'one\ntwo\n\nthree')],
  'wide characters': [p('a', 'emoji 👋🏽 then 日本語 and 𝒳 é')],
  headings: [
    { id: 'h1', type: 'heading', props: { level: 1 }, content: 'One' },
    { id: 'h2', type: 'heading', props: { level: 2, textAlignment: 'center' }, content: 'Two' },
    { id: 'h3', type: 'heading', props: { level: 3, isToggleable: true }, content: 'Three' },
  ],
  lists: [
    { id: 'b', type: 'bulletListItem', content: 'bullet' },
    { id: 'n', type: 'numberedListItem', props: { start: 3 }, content: 'numbered' },
    { id: 'n2', type: 'numberedListItem', content: 'numbered again' },
    { id: 'c', type: 'checkListItem', props: { checked: true }, content: 'done' },
    { id: 'c2', type: 'checkListItem', content: 'to do' },
    { id: 'tg', type: 'toggleListItem', props: { textColor: 'red' }, content: 'toggle' },
  ],
  quote: [{ id: 'q', type: 'quote', props: { backgroundColor: 'gray' }, content: [t('said', { italic: true })] }],
  'code block': [{ id: 'cb', type: 'codeBlock', props: { language: 'ts' }, content: 'const a = 1;\n\n```\nreturn a' }],
  divider: [p('a', 'above'), { id: 'd', type: 'divider' }, p('b', 'below')],
  media: ['file', 'audio', 'video', 'image'].map((type) => ({
    id: type,
    type,
    props: { url: `https://example.com/${type}`, name: type, caption: 'A caption' },
  })),
  'image width': [
    {
      id: 'img',
      type: 'image',
      props: { url: 'https://example.com/i.png', previewWidth: 320, showPreview: false, textAlignment: 'right' },
    },
  ],
  'database view': [
    {
      id: 'dv',
      type: 'databaseView',
      props: { databaseId: 'db123', viewId: 'v1', config: '{"limit":5}' },
    },
  ],
  'block colours': [
    p('a', 'centred', { props: { textAlignment: 'center', textColor: 'blue', backgroundColor: 'yellow' } }),
  ],
  nesting: [
    {
      ...p('top', 'top'),
      children: [
        { ...p('mid', 'middle'), children: [p('deep', 'deep'), { id: 'deep2', type: 'bulletListItem', content: 'x' }] },
        p('mid2', 'middle two'),
      ],
    },
    p('after', 'after'),
  ],
  'simple table': [
    {
      id: 'tb',
      type: 'table',
      content: {
        type: 'tableContent',
        headerRows: 1,
        columnWidths: [160, 240],
        rows: [{ cells: [[t('A|B')], [t('C')]] }, { cells: [[t('D')], [t('E', { bold: true })]] }],
      },
    },
  ],
  'table cells': [
    {
      id: 'tc',
      type: 'table',
      props: { textColor: 'red' },
      content: {
        type: 'tableContent',
        headerCols: 1,
        columnWidths: [100, null, 120],
        rows: [
          {
            cells: [
              {
                type: 'tableCell',
                props: { backgroundColor: 'blue', textColor: 'white', textAlignment: 'center', colspan: 2 },
                content: [t('wide')],
              },
              { type: 'tableCell', content: [t('c')] },
            ],
          },
          {
            cells: [
              { type: 'tableCell', props: { rowspan: 2 }, content: [t('tall')] },
              { type: 'tableCell', content: [t('x\ny')] },
              { type: 'tableCell', content: [] },
            ],
          },
          { cells: [{ type: 'tableCell', content: [t('m')] }, { type: 'tableCell', content: [t('n')] }] },
        ],
      },
    },
  ],
  // Refused by today's code: krnl-docs must refuse them with the same words.
  'code link': [p('a', [{ type: 'link', href: 'https://x.test', content: [t('code link', { code: true })] }])],
  'duplicate ids': [p('same', 'one'), p('same', 'two')],
  'unknown type': [{ id: 'u', type: 'callout', content: 'x' }],
  'unknown prop': [{ id: 'u', type: 'heading', props: { colour: 'red' }, content: 'x' }],
  'bad level': [{ id: 'u', type: 'heading', props: { level: 9 }, content: 'x' }],
  'bad style': [p('a', [t('x', { bold: 'yes' })])],
  'bad mention': [p('a', [{ type: 'mention', props: { memberId: 'NOPE', name: 'x' } }])],
};

// Documents written as Markdown, as agents write them: today's parser makes the blocks.
const markdown: Record<string, string> = {
  'markdown page': [
    '# Release notes',
    '',
    'Some **bold**, _italic_, ~~struck~~ and `code` text with [a link](https://x.test/a_b).',
    '',
    '- one',
    '- two',
    '  - nested',
    '',
    '1. first',
    '2. second',
    '',
    '- [ ] to do',
    '- [x] done',
    '',
    '> quoted words',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '---',
    '',
    '| A | B |',
    '| --- | --- |',
    '| 1 | **2** |',
    '',
  ].join('\n'),
  'markdown headings': '## Two\n\n### Three\n\nText after.\n',
  'markdown wide characters': 'Emoji 👋🏽, 日本語, and a line  \nbreak.\n',
};
let counter = 0;
const withIds = (blocks: any[]): any[] =>
  blocks.map((b) => ({ ...b, id: b.id ?? `md-${++counter}`, children: withIds(b.children ?? []) }));
for (const [name, md] of Object.entries(markdown)) corpus[name] = withIds(markdownToBlocks(md) as any[]);

const errorMessage = (e: any) => e?.data?.message ?? String(e?.message ?? e);
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

const cases = Object.entries(corpus).map(([name, blocks]) => {
  try {
    const doc = blocksNode(blocks);
    const json = doc.toJSON();
    // The document as stored: today keeps its JSON text, so a column width that blocksNode
    // leaves undefined is kept as null.
    const ydoc = prosemirrorToYDoc(parseDocument(JSON.stringify(json)), FRAGMENT);
    return {
      name,
      ...(markdown[name] !== undefined ? { markdownIn: markdown[name] } : {}),
      blocks,
      pm: json,
      pmString: JSON.stringify(json),
      blocksOut: documentBlocks(doc),
      markdown: documentMarkdown(doc),
      yjs: base64(Y.encodeStateAsUpdate(ydoc)),
      ydump: dumpFragment(ydoc.getXmlFragment(FRAGMENT)),
    };
  } catch (e) {
    return { name, blocks, error: errorMessage(e) };
  }
});

// Stored content that parseDocument reads, or refuses.
const s = documentSchema();
const parses = [
  ['empty doc', '{"type":"doc"}'],
  ['not json', '{"type":'],
  ['unknown node', '{"type":"doc","content":[{"type":"nope"}]}'],
  [
    'two groups',
    JSON.stringify({
      type: 'doc',
      content: [
        { type: 'blockGroup', content: [{ type: 'blockContainer', attrs: { id: 'a' }, content: [{ type: 'paragraph' }] }] },
        { type: 'blockGroup', content: [{ type: 'blockContainer', attrs: { id: 'b' }, content: [{ type: 'paragraph' }] }] },
      ],
    }),
  ],
  [
    'code and link marks',
    JSON.stringify({
      type: 'doc',
      content: [
        {
          type: 'blockGroup',
          content: [
            {
              type: 'blockContainer',
              attrs: { id: 'a' },
              content: [
                {
                  type: 'paragraph',
                  content: [{ type: 'text', text: 'x', marks: [{ type: 'code' }, { type: 'link', attrs: { href: 'h' } }] }],
                },
              ],
            },
          ],
        },
      ],
    }),
  ],
  ...cases.filter((c) => 'pmString' in c).map((c: any) => [`stored ${c.name}`, c.pmString]),
].map(([name, content]) => {
  try {
    return { name, content, pm: parseDocument(content).toJSON() };
  } catch (e) {
    return { name, content, error: errorMessage(e) };
  }
});

void s;
process.stdout.write(JSON.stringify({ cases, parses }, null, 1) + '\n');
