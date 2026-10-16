import { expect, test } from 'vitest';
import { blocksToMarkdown, markdownToBlocks } from './lib/blocknote';
import { blocksNode, documentBlocks, documentMarkdown } from './lib/document';

const round = (md: string) => blocksToMarkdown(markdownToBlocks(md));

test('markdown survives a round trip through blocks', () => {
  const md = [
    '# Launch plan',
    '',
    'Ship **Atlas** to *everyone*, see [site](https://example.com) and `code`.',
    '',
    '- one',
    '  - nested',
    '- two',
    '',
    '1. first',
    '2. second',
    '',
    '- [x] done',
    '- [ ] todo',
    '',
    '> quote',
    '',
    '```ts',
    'const a = 1;',
    '```',
    '',
    '---',
    '',
  ].join('\n');
  expect(round(md)).toBe(md);
});

test('text that only looks like syntax stays text', () => {
  const blocks = [{ type: 'paragraph', content: [{ type: 'text', text: '# not a heading', styles: {} }] }];
  const md = blocksToMarkdown(blocks);
  expect(md).toBe('\\# not a heading\n');
  expect(markdownToBlocks(md)[0].type).toBe('paragraph');
});

test('ordinary block IDs keep Markdown readable', () => {
  expect(
    blocksToMarkdown([
      {
        id: 'heading-id',
        type: 'heading',
        props: {
          level: 4,
          textColor: 'default',
          backgroundColor: 'default',
          textAlignment: 'left',
          isToggleable: false,
        },
        content: [{ type: 'text', text: 'Readable', styles: {} }],
        children: [],
      },
    ]),
  ).toBe('#### Readable\n');
});

test('rich block Markdown retains kinds, IDs, media metadata, tables and toggle children', () => {
  const text = (value: string) => [{ type: 'text', text: value, styles: {} }];
  const blocks = [
    {
      id: 'toggle',
      type: 'toggleListItem',
      props: { textColor: 'red' },
      content: text('Details'),
      children: [{ id: 'child', type: 'paragraph', content: text('Hidden text') }],
    },
    ...['file', 'audio', 'video', 'image'].map((type) => ({
      id: type,
      type,
      props: { url: `https://example.com/${type}`, name: type, caption: 'Caption ``` with ticks' },
    })),
    {
      id: 'table',
      type: 'table',
      content: {
        type: 'tableContent',
        headerRows: 1,
        columnWidths: [160, 240],
        rows: [{ cells: [text('A|B'), text('C')] }, { cells: [text('D'), text('E')] }],
      },
    },
  ];
  expect(markdownToBlocks(blocksToMarkdown(blocks))).toEqual(blocks);
});

test('unrepresentable formatting and paragraph children roundtrip using rich fences', () => {
  const blocks = [
    {
      id: 'parent',
      type: 'paragraph',
      props: { textAlignment: 'center' },
      content: [{ type: 'text', text: 'Emphasis', styles: { underline: true } }],
      children: [{ id: 'child', type: 'paragraph', content: [] }],
    },
  ];
  expect(markdownToBlocks(blocksToMarkdown(blocks))).toEqual(blocks);
});

test('fenced code preserves embedded fences and repeated blank lines', () => {
  const content = 'first\n\n\n```\nlast';
  expect(
    markdownToBlocks(blocksToMarkdown([{ type: 'codeBlock', props: { language: 'ts' }, content }]))[0],
  ).toMatchObject({ type: 'codeBlock', props: { language: 'ts' }, content });
});

test.each(['1. plain text', '- plain text', '---', '# plain text', '~~plain text~~'])(
  'paragraph syntax remains literal: %s',
  (text) => {
    const parsed = markdownToBlocks(
      blocksToMarkdown([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]),
    );
    expect(parsed[0]).toMatchObject({ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] });
  },
);

test('inline code handles embedded ticks and tables retain their header row', () => {
  const parsed = markdownToBlocks(
    blocksToMarkdown([{ type: 'paragraph', content: [{ type: 'text', text: '`a`', styles: { code: true } }] }]),
  );
  expect(parsed[0].content).toEqual([{ type: 'text', text: '`a`', styles: { code: true } }]);
  expect(markdownToBlocks('| Header | Value |\n| --- | --- |\n| One | Two |')[0]).toMatchObject({
    type: 'table',
    content: { headerRows: 1, rows: [{ cells: expect.any(Array) }, { cells: expect.any(Array) }] },
  });
});

test('invalid rich notation is rejected instead of silently becoming text', () => {
  expect(() => markdownToBlocks('```atlas-block\n{"type":\n```')).toThrow('Invalid atlas-block JSON');
});

test('ordered list starts, table alignment and formatting whitespace remain reversible', () => {
  expect(round('41. First\n42. Second\n')).toBe('41. First\n42. Second\n');
  const table = markdownToBlocks('| Left | Right |\n| :--- | ---: |\n| One | Two |')[0];
  expect(table.content).toMatchObject({
    rows: [
      { cells: [{ props: { textAlignment: 'left' } }, { props: { textAlignment: 'right' } }] },
      { cells: expect.any(Array) },
    ],
  });
  const blocks = [
    { id: 'styled', type: 'paragraph', content: [{ type: 'text', text: ' bold ', styles: { bold: true } }] },
  ];
  expect(markdownToBlocks(blocksToMarkdown(blocks))).toEqual(blocks);
});

test('the reserved rich fence language cannot turn a code block into another kind', () => {
  const blocks = [
    {
      id: 'literal-extension',
      type: 'codeBlock',
      props: { language: 'atlas-block' },
      content: '{"type":"file","props":{"url":"https://example.com/a"}}',
    },
  ];
  expect(markdownToBlocks(blocksToMarkdown(blocks))).toEqual(blocks);
});

test('a plain table reads as a Markdown table, and a styled one keeps the lossless fence', async () => {
  const { blocksNode, documentBlocks, documentMarkdown } = await import('./lib/document');
  const md = '| Step | Price | Notes |\n| --- | :---: | ---: |\n| Review | Free | No **signup** |\n| Report | ₹149 | a \\| pipe |\n';
  const once = documentMarkdown(blocksNode(markdownToBlocks(md)));
  expect(once).toBe(md);
  expect(documentMarkdown(blocksNode(markdownToBlocks(once) as never))).toBe(once);
  const blocks = documentBlocks(blocksNode(markdownToBlocks(md))) as {
    content: { rows: { cells: { props: Record<string, unknown> }[] }[] };
  }[];
  blocks[0].content.rows[1].cells[0].props.backgroundColor = 'yellow';
  const styled = documentMarkdown(blocksNode(blocks));
  expect(styled).toContain('```atlas-block');
  expect(documentBlocks(blocksNode(markdownToBlocks(styled) as never))).toEqual(blocks);
});

test('reference-style images and links resolve against their definitions', () => {
  const blocks = markdownToBlocks(
    '![Plan][img]\n\nSee [Atlas][a] for more.\n\n[img]: https://example.com/plan.png\n[a]: https://atlas.example/start',
  );
  expect(blocks[0]).toEqual({ type: 'image', props: { url: 'https://example.com/plan.png', caption: 'Plan' } });
  expect(blocks[1]).toMatchObject({
    type: 'paragraph',
    content: [
      { type: 'text', text: 'See ' },
      { type: 'link', href: 'https://atlas.example/start', content: [{ type: 'text', text: 'Atlas' }] },
      { type: 'text', text: ' for more.' },
    ],
  });
  // A reference with no definition is literal text, as CommonMark has it.
  expect(JSON.stringify(markdownToBlocks('[Missing][nope]'))).toContain('Missing');
});

test('nested numbered lists export under their markers and read back with the same nesting', () => {
  const source = '1. Parent\n   1. Nested\n      - Deep\n2. Second\n';
  const once = markdownToBlocks(source);
  const exported = blocksToMarkdown(once);
  expect(exported).toContain('   1. Nested');
  expect(exported).toContain('      - Deep');
  expect(markdownToBlocks(exported)).toEqual(once);
  expect(once).toHaveLength(2);
  expect(once[0].children?.[0]?.children?.[0]).toMatchObject({ type: 'bulletListItem' });
});

test('a numbered item past nine keeps its children under the wider marker', () => {
  const source = '9. Nine\n10. Ten\n    - Under ten\n';
  const once = markdownToBlocks(source);
  const exported = blocksToMarkdown(once);
  expect(markdownToBlocks(exported)).toEqual(once);
});

test('a database block whose names are not text falls back to its ids instead of printing an object', () => {
  const md = blocksToMarkdown([
    { type: 'databaseView', props: { databaseName: { forged: true }, databaseId: 'db1', viewName: ['Board'], url: { href: 'x' } } },
  ]);
  expect(md.split('\n').slice(1, 3)).toEqual(['db1 · View', '']);
  expect(md).not.toContain('[object Object]');
});

const viaEditor = (md: string) => documentMarkdown(blocksNode(markdownToBlocks(md)));
const exported = (text: string) =>
  documentMarkdown(blocksNode([{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }]));
const plain = (md: string) =>
  JSON.stringify(documentBlocks(blocksNode(markdownToBlocks(md)))).replace(
    /"(id|props)":(\{[^}]*\}|"[^"]*"),?/g,
    '',
  );

test('import keeps lists, code and nested quotes inside a quote', () => {
  const md = '> Intro\n>\n> - one\n> - two\n>\n> ```js\n> code()\n> ```\n>\n> > inner **bold**\n';
  expect(viaEditor(md)).toBe(md);
  const [quote] = markdownToBlocks(md);
  expect(quote.children?.map((child) => child.type)).toEqual([
    'bulletListItem',
    'bulletListItem',
    'codeBlock',
    'quote',
  ]);
});

test('import keeps inline image addresses, footnotes and front matter', () => {
  expect(viaEditor('See ![diagram](https://x.test/a.png) here')).toBe('See [diagram](https://x.test/a.png) here\n');
  expect(viaEditor('![alt][img] inline\n\n[img]: https://x.test/i.png')).toBe('[alt](https://x.test/i.png) inline\n');
  const footnote = viaEditor('Claim[^1] here.\n\n[^1]: The source.');
  expect(plain(footnote)).toContain('Claim[^1] here.');
  expect(plain(footnote)).toContain('[^1]: The source.');
  expect(viaEditor('---\ntitle: Hello\ntags: [a]\n---\n\nBody')).toBe(
    '```yaml\ntitle: Hello\ntags: [a]\n```\n\nBody\n',
  );
  // Dividers around ordinary text are not front matter.
  expect(markdownToBlocks('---\n\nIntro\n\n---\n\nText').map((b) => b.type)).toEqual([
    'divider',
    'paragraph',
    'divider',
    'paragraph',
  ]);
});

test('export keeps entities, angle brackets, addresses and leading spaces as typed', () => {
  for (const text of [
    'Type &amp; to get & and &lt; or &#169;',
    'Use <Widget> and <b>bold</b>',
    '<https://x.test>',
    'see https://x.test/a_b_c, then (www.x.test/p*q).',
    'https://x.test/a_b|c',
    '    indented words\n  second line',
  ]) {
    const back = documentBlocks(blocksNode(markdownToBlocks(exported(text)))) as {
      content: { type: string; text?: string; content?: { text: string }[] }[];
    }[];
    const read = back[0].content
      .map((c) => (c.type === 'link' ? c.content!.map((x) => x.text).join('') : c.text))
      .join('');
    expect(read).toBe(text);
  }
  // An address keeps its underscores rather than gaining backslashes.
  expect(exported('see https://x.test/a_b_c')).toBe('see https://x.test/a_b_c\n');
});

test('a table cell with an address holding "|" keeps the exact form, not a broken row', () => {
  const cell = (text: string) => [{ type: 'text', text, styles: {} }];
  const md = documentMarkdown(
    blocksNode([
      {
        type: 'table',
        content: {
          type: 'tableContent',
          headerRows: 1,
          rows: [{ cells: [cell('Link')] }, { cells: [cell('https://x.test/a|b')] }],
        },
      },
    ]),
  );
  expect(md).toContain('atlas-block');
  expect(md).toContain('https://x.test/a|b');
});
