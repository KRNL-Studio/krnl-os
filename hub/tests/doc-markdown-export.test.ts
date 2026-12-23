// Download Markdown writes Markdown a person can open anywhere (F13): a table is a GFM table, an image travels
// inside the file, a link to another page has no machine address in it, and Import reads it back as it left.
import { describe, expect, test, vi } from 'vitest';
import { blocksToMarkdown, markdownToBlocks } from './core';
import { markdownHeading, parseImportedDocument } from '../src/knowledge/document';
import { internalDocTargets } from './core';
import { readableMarkdown, relativePageLink, type ExportBlock } from '../src/docs/markdownExport';
import {
  alreadyImported,
  importWithImages,
  MAX_IMPORT_IMAGES,
  placeImages,
  takeInlineImages,
  TOO_MUCH_TEXT,
  tooManyImages,
  tooMuchText,
  withPendingNotes,
} from '../src/knowledge/importImages';

const ORIGIN = 'http://127.0.0.1:47000';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const text = (value: string, styles: Record<string, boolean> = {}) => ({ type: 'text', text: value, styles });
const cell = (value: string, textAlignment = 'left') => ({
  type: 'tableCell',
  content: value ? [text(value)] : [],
  props: { backgroundColor: 'default', textColor: 'default', textAlignment, colspan: 1, rowspan: 1 },
});

/** The page from the finding: a page link, an image and a table made in the editor (no header row). */
const page: ExportBlock[] = [
  { id: 'h', type: 'heading', props: { level: 2, textColor: 'default' }, content: [text('Next steps')], children: [] },
  {
    id: 'p',
    type: 'paragraph',
    props: { textAlignment: 'left' },
    content: [
      text('See '),
      { type: 'link', href: `${ORIGIN}/w/ws1/p/proj1/docs/doc2`, content: [text('Brand guidelines')] },
      text(' first.'),
    ],
    children: [],
  },
  {
    id: 'i',
    type: 'image',
    props: { url: 'atlas://file/kg2038kx88qftw1xnys9m4dc1zh863hq', name: 'banner.png', caption: '', showPreview: true },
    children: [],
  },
  {
    id: 't',
    type: 'table',
    props: { textColor: 'default' },
    content: {
      type: 'tableContent',
      columnWidths: [null, null, null],
      rows: [
        { cells: [cell('Task'), cell('Owner'), cell('')] },
        {
          cells: [
            cell('Venue | shortlist'),
            cell(''),
            {
              type: 'tableCell',
              content: [
                text('Ask '),
                { type: 'mention', props: { memberId: 'k57038kx7rvk6w9cjnyanyxa6qn8cp8a', name: 'Alex Tester' } },
                text(' today', { bold: true }),
              ],
              props: { textAlignment: 'left' },
            },
          ],
        },
      ],
    },
    children: [],
  },
];

const image = async (url: string) => (url === 'atlas://file/kg2038kx88qftw1xnys9m4dc1zh863hq' ? PNG : undefined);

describe('readable Markdown', () => {
  test('the page from the finding: no atlas-block, a table, the image inside, a link from the root', async () => {
    const { markdown, losses } = await readableMarkdown(page, { origin: ORIGIN, image });
    expect(markdown).not.toContain('atlas-block');
    expect(markdown).not.toContain('atlas://');
    expect(markdown).not.toContain('127.0.0.1');
    expect(markdown).toBe(
      [
        '## Next steps',
        '',
        'See [Brand guidelines](/w/ws1/p/proj1/docs/doc2) first.',
        '',
        `![](${PNG} "banner.png")`,
        '',
        '| Task | Owner |   |',
        '| --- | --- | --- |',
        '| Venue \\| shortlist |   | Ask [@Alex Tester](mention:k57038kx7rvk6w9cjnyanyxa6qn8cp8a) **today** |',
        '',
      ].join('\n'),
    );
    expect(losses).toEqual({ headerlessTable: 1 });
  });

  test('the stored form of the same page is the lossless fence a person cannot read', () => {
    // What Download Markdown wrote before: the reason for this module.
    expect(blocksToMarkdown(page)).toContain('```atlas-block');
  });

  test('an image whose bytes cannot be read is named, and counted for the warning', async () => {
    const { markdown, losses } = await readableMarkdown(page, { origin: ORIGIN, image: async () => undefined });
    expect(markdown).toContain('*Image not included: banner.png*');
    expect(losses).toEqual({ headerlessTable: 1, images: 1 });
  });

  test('a web image keeps its address; a file other than an image is named, not inlined', async () => {
    const { markdown, losses } = await readableMarkdown(
      [
        { type: 'image', props: { url: 'https://example.com/a.png', caption: 'The mark', name: 'a.png' } },
        { type: 'file', props: { url: 'atlas://file/abc', name: 'budget.xlsx' } },
        { type: 'file', props: { url: 'https://example.com/plan.pdf', name: 'plan.pdf' } },
      ],
      { origin: ORIGIN, image },
    );
    expect(markdown.split('\n\n')).toEqual([
      '![The mark](https://example.com/a.png "a.png")',
      '*File not included: budget.xlsx*',
      '[plan.pdf](https://example.com/plan.pdf)\n',
    ]);
    // A web image keeps its address, so nothing is lost; each file is left out and counted.
    expect(losses).toEqual({ files: 2 });
  });

  test("a signed address of the page's own file is never written out, only its bytes", async () => {
    // A link signed by an earlier desktop launch, on another port: no `own` check knows it, and it still stays out.
    const signed = 'http://127.0.0.1:51234/api/storage/get?storageId=kg2038kx88qftw1xnys9m4dc1zh863hq&token=secret-token';
    const blocks: ExportBlock[] = [
      { type: 'image', props: { url: signed, name: 'banner.png' } },
      { type: 'file', props: { url: signed, name: 'budget.xlsx' } },
    ];
    const own = () => false;
    const inlined = await readableMarkdown(blocks, { origin: ORIGIN, own, image: async () => PNG });
    expect(inlined.markdown).not.toContain('secret-token');
    expect(inlined.markdown).toContain(`![](${PNG} "banner.png")`);
    expect(inlined.markdown).toContain('*File not included: budget.xlsx*');
    const unread = await readableMarkdown(blocks, { origin: ORIGIN, own });
    expect(unread.markdown).not.toContain('secret-token');
    expect(unread.losses.images).toBe(1);
  });

  test('images past the size budget are named instead, later ones first, and never read', async () => {
    const blocks: ExportBlock[] = [
      { type: 'image', props: { url: 'atlas://file/one', name: 'one.png' } },
      { type: 'image', props: { url: 'atlas://file/two', name: 'two.png' } },
      { type: 'image', props: { url: 'atlas://file/three', name: 'three.png' } },
    ];
    const read = vi.fn(async () => PNG);
    const { markdown, losses } = await readableMarkdown(blocks, { origin: ORIGIN, image: read, budget: PNG.length });
    expect(markdown).toBe(
      `![](${PNG} "one.png")\n\n*Image not included: two.png*\n\n*Image not included: three.png*\n`,
    );
    expect(losses).toEqual({ images: 2 });
    // Each read is told the room left; once there is none, nothing more is read at all.
    expect(read.mock.calls).toEqual([['atlas://file/one', PNG.length]]);
  });

  test('no more images go in than Import takes from one file, so the download can be imported again', async () => {
    const blocks: ExportBlock[] = Array.from({ length: 201 }, (_, i) => ({ type: 'image', props: { url: `atlas://file/i${i}`, name: `i${i}.png` } }));
    const read = vi.fn(async () => PNG);
    const { markdown, losses } = await readableMarkdown(blocks, { origin: ORIGIN, image: read });
    expect(read).toHaveBeenCalledTimes(200);
    expect(losses).toEqual({ images: 1 });
    expect(markdown).toContain('*Image not included: i200.png*');
    expect(takeInlineImages(markdown).images).toHaveLength(MAX_IMPORT_IMAGES);
  });

  test('inline SVG, which Import keeps as text, has a budget of its own', async () => {
    const svg = `data:image/svg+xml;base64,${'A'.repeat(200_000)}`;
    const { markdown, losses } = await readableMarkdown(
      [
        { type: 'image', props: { url: 'atlas://file/a', name: 'a.svg' } },
        { type: 'image', props: { url: 'atlas://file/b', name: 'b.svg' } },
        { type: 'image', props: { url: 'atlas://file/c', name: 'c.png' } },
      ],
      { origin: ORIGIN, image: async (url) => (url.endsWith('c') ? PNG : svg) },
    );
    expect(markdown).toContain(`![](${svg} "a.svg")`);
    expect(markdown).toContain('*Image not included: b.svg*');
    expect(markdown).toContain(`![](${PNG} "c.png")`);
    expect(losses).toEqual({ images: 1 });
    expect(tooMuchText(placeImages(takeInlineImages(markdown).markdown, new Map()))).toBe(false);
  });

  test('an image too large for the room left is named, and the next one that fits still goes in', async () => {
    const big = `data:image/png;base64,${'A'.repeat(PNG.length * 2)}`;
    const image = vi.fn(async (url: string, room: number) => {
      const data = url.endsWith('big') ? big : PNG;
      return data.length <= room ? data : undefined;
    });
    const { markdown, losses } = await readableMarkdown(
      [
        { type: 'image', props: { url: 'atlas://file/big', name: 'big.png' } },
        { type: 'image', props: { url: 'atlas://file/small', name: 'small.png' } },
      ],
      { origin: ORIGIN, image, budget: PNG.length + 10 },
    );
    expect(markdown).toBe(`*Image not included: big.png*\n\n![](${PNG} "small.png")\n`);
    expect(losses).toEqual({ images: 1 });
    expect(image.mock.calls.map((call) => call[1])).toEqual([PNG.length + 10, PNG.length + 10]);
  });

  test("a database view links to the database from the root; a live app page is named", async () => {
    const { markdown, losses } = await readableMarkdown(
      [
        { type: 'databaseView', props: { databaseName: 'Venues', viewName: 'Table', url: '/w/ws1/p/p1/databases/db1?view=v1' } },
        { type: 'appPage', props: { pageId: 'ap1' } },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe('[Venues · Table](/w/ws1/p/p1/databases/db1?view=v1)\n\n*Not included: an app page*\n');
    expect(losses).toEqual({ views: 1, apps: 1 });
  });

  test('headings, lists, checks, quotes, code and styles read as Markdown', async () => {
    const { markdown } = await readableMarkdown(
      [
        { type: 'heading', props: { level: 1 }, content: [text('Title')] },
        { type: 'bulletListItem', content: [text('one')], children: [{ type: 'bulletListItem', content: [text('inner')] }] },
        { type: 'bulletListItem', content: [text('two')] },
        { type: 'numberedListItem', content: [text('first')] },
        { type: 'numberedListItem', content: [text('second')] },
        { type: 'checkListItem', props: { checked: true }, content: [text('done')] },
        { type: 'quote', content: [text('Said once')] },
        { type: 'codeBlock', props: { language: 'ts' }, content: [text('const a = `b`;')] },
        { type: 'paragraph', content: [text('bold', { bold: true }), text(' and '), text('code', { code: true }), text(' and '), text('gone', { strike: true })] },
        { type: 'paragraph', content: [] },
        { type: 'divider' },
        { type: 'paragraph', content: [text('# not a heading, 1. not a list')] },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe(
      [
        '# Title',
        '',
        '- one',
        '  - inner',
        '- two',
        '',
        '1. first',
        '2. second',
        '',
        '- [x] done',
        '',
        '> Said once',
        '',
        '```ts',
        'const a = `b`;',
        '```',
        '',
        '**bold** and `code` and ~~gone~~',
        '',
        // An empty paragraph between blocks is a gap the writer left: it stays.
        '&nbsp;',
        '',
        '---',
        '',
        '\\# not a heading, 1. not a list',
        '',
      ].join('\n'),
    );
  });

  test('a code block keeps its blank lines', async () => {
    const code = 'def a():\n    pass\n\n\ndef b():\n    pass';
    const { markdown } = await readableMarkdown(
      [
        { type: 'codeBlock', props: { language: 'python' }, content: [text(code)] },
        { type: 'paragraph', content: [text('after')] },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe(['```python', code, '```', '', 'after', ''].join('\n'));
    expect(markdownToBlocks(markdown)[0]).toMatchObject({ type: 'codeBlock', content: code });
  });

  test('a pipe in code or an address stays inside its table cell', async () => {
    const { markdown } = await readableMarkdown(
      [
        {
          type: 'table',
          content: {
            type: 'tableContent',
            rows: [
              { cells: [cell('Command'), cell('Link'), cell('Address')] },
              {
                cells: [
                  { type: 'tableCell', content: [text('a | b', { code: true })] },
                  { type: 'tableCell', content: [{ type: 'link', href: 'https://example.com/?q=a|b', content: [text('query')] }] },
                  cell('https://example.com/?q=a|b'),
                ],
              },
            ],
          },
        },
      ],
      { origin: ORIGIN },
    );
    // An address with a pipe cannot be <...> in a cell (the backslash before the pipe would stay in it), so it is
    // escaped text. GFM's own pass over the read text links it again, with the text exactly as it was.
    expect(markdown).toContain('| `a \\| b` | [query](https://example.com/?q=a\\|b) | https\\://example.com/?q=a\\|b |');
    const rows = (markdownToBlocks(markdown)[0].content as { rows: { cells: unknown[] }[] }).rows;
    expect(rows[1].cells).toHaveLength(3);
    expect(rows[1].cells[0]).toEqual([text('a | b', { code: true })]);
    const address = 'https://example.com/?q=a|b';
    expect(rows[1].cells[2]).toEqual([{ type: 'link', href: address, content: [text(address)] }]);
  });

  test('a line break in a heading or a cell becomes a space, so the block stays whole', async () => {
    const { markdown } = await readableMarkdown(
      [
        { type: 'heading', props: { level: 2 }, content: [text('Two\nlines')] },
        { type: 'table', content: { type: 'tableContent', rows: [{ cells: [cell('a\nb')] }] } },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe('## Two lines\n\n| a b |\n| --- |\n');
    expect(markdownToBlocks(markdown).map((b) => b.type)).toEqual(['heading', 'table']);
  });

  test('the escapes the stored form needs: after an address, leading spaces, a list from zero', async () => {
    const { markdown } = await readableMarkdown(
      [
        { type: 'paragraph', content: [text('see https://example.com* now')] },
        { type: 'paragraph', content: [text('    indented, not code')] },
        { type: 'numberedListItem', props: { start: 0 }, content: [text('zero')] },
        { type: 'numberedListItem', content: [text('one')] },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe(
      ['see <https://example.com>\\* now', '', '&#32;&#32;&#32;&#32;indented, not code', '', '0. zero', '1. one', ''].join('\n'),
    );
    const back = markdownToBlocks(markdown);
    expect(back[0].content).toContainEqual(expect.objectContaining({ type: 'link', href: 'https://example.com' }));
    expect(back[1]).toMatchObject({ type: 'paragraph', content: [text('    indented, not code')] });
  });

  test('only links into this app lose their address; the desktop app counts at any loopback port', () => {
    expect(relativePageLink('http://127.0.0.1:51234/w/ws1/docs/doc9', 'http://127.0.0.1:47000')).toBe('/w/ws1/docs/doc9');
    expect(relativePageLink('https://os.krnl.studio/w/ws1/p/p1/docs/doc9#b1', 'https://os.krnl.studio')).toBe('/w/ws1/p/p1/docs/doc9#b1');
    expect(relativePageLink('https://example.com/w/ws1/docs/doc9', 'https://os.krnl.studio')).toBe('https://example.com/w/ws1/docs/doc9');
    expect(relativePageLink('https://os.krnl.studio/pricing', 'https://os.krnl.studio')).toBe('https://os.krnl.studio/pricing');
    expect(relativePageLink('mailto:a@example.com', 'https://os.krnl.studio')).toBe('mailto:a@example.com');
  });
});

/* ---- What Import reads back is what the page said ---------------------------------------------------------- */

type Styles = Record<string, boolean>;
type Node = { type: string; text?: string; styles?: Styles; content?: unknown };
const B = { bold: true };
const I = { italic: true };
const S = { strike: true };
/** A paragraph of runs: a string is plain text, a pair is text with marks. */
const para = (...runs: (string | [string, Styles])[]): ExportBlock => ({
  type: 'paragraph',
  content: runs.map((run) => (typeof run === 'string' ? text(run) : text(run[0], run[1]))),
});
const MARK_NAMES = ['bold', 'italic', 'strike', 'code'];
/** Each character of inline content with the marks on it. */
function chars(content: unknown): { ch: string; marks: string }[] {
  const out: { ch: string; marks: string }[] = [];
  for (const node of (Array.isArray(content) ? content : []) as Node[]) {
    if (node.type === 'text')
      for (const ch of Array.from(node.text ?? '')) out.push({ ch, marks: MARK_NAMES.filter((m) => node.styles?.[m]).join('+') });
    else if (node.type === 'link') out.push(...chars(node.content));
  }
  return out;
}
const plain = (content: unknown) => chars(content).map((c) => c.ch).join('');
/** The marks on each letter and digit: spaces and punctuation may move outside a mark, a word may not. */
const wordMarks = (content: unknown) => chars(content).filter((c) => /[\p{L}\p{N}]/u.test(c.ch)).map((c) => `${c.ch}:${c.marks}`);
async function readBack(blocks: ExportBlock[]) {
  const out = await readableMarkdown(blocks, { origin: ORIGIN });
  return { ...out, blocks: markdownToBlocks(out.markdown) };
}
/** One paragraph out and one paragraph back, with the same text, and the same marks on its words unless one was
 *  counted as dropped. */
async function sameParagraph(block: ExportBlock) {
  const { markdown, losses, blocks } = await readBack([block]);
  const why = `${JSON.stringify(block.content)} written as ${JSON.stringify(markdown)}`;
  expect(blocks.map((b) => b.type), why).toEqual(['paragraph']);
  expect(plain(blocks[0].content), why).toBe(plain(block.content));
  if (!losses.formatting) expect(wordMarks(blocks[0].content), why).toEqual(wordMarks(block.content));
  else
    for (const [i, mark] of wordMarks(blocks[0].content).entries())
      for (const m of mark.split(':')[1].split('+').filter(Boolean)) expect(wordMarks(block.content)[i], why).toContain(m);
  return markdown;
}

describe('Import reads back what the page said', () => {
  test('a line Markdown would read as the start of a block stays text, alone or after a line break', async () => {
    const lines = [
      '=', '==', '--', '---', '- - -', '-', '+', '*', '1.', '1)', '12. item', '1986. A good year', '- item', '+ item',
      '* item', '# title', '#', '> quote', '>', ':-:', '| a |', '```', '~~~', '    four spaces', '\ttab', '<div>',
      '[x]: /y', '***', '___', '+++', '= = =', '-1', '+1', '2026.',
    ];
    for (const line of lines) {
      await sameParagraph(para(line));
      await sameParagraph(para(`Total\n${line}`));
    }
  });

  test('an empty line inside a paragraph keeps the paragraph whole', async () => {
    await sameParagraph(para('First\n\nThird'));
    await sameParagraph(para('a\n\n\nb'));
    await sameParagraph(para('\nstarts on a new line'));
    const { markdown } = await readBack([para('First\n\nThird')]);
    expect(markdown).toBe('First\\\n\\\nThird\n');
  });

  test('a mark beside punctuation, in any script, is moved so Markdown reads it', async () => {
    const cases: [ExportBlock, string][] = [
      [para(['Note:', B], 'Remember'), '**Note**:Remember'],
      [para(['「重要」', B], 'です'), '**「重要**」です'],
      [para('これは', ['「重要」', B], 'です'), 'これは「**重要**」です'],
      [para(['bold ', B], 'after'), '**bold** after'],
      [para('before', [' bold', B]), 'before **bold**'],
      [para('x', ['(y)', B], 'z'), 'x(**y**)z'],
      [para('x', ['€5', B]), 'x€**5**'],
      [para(['¡Hola!', I], 'amigo'), '*¡Hola*\\!amigo'],
      [para('a', ['b', B], 'c'), 'a**b**c'],
    ];
    for (const [block, expected] of cases) expect(await sameParagraph(block)).toBe(`${expected}\n`);
  });

  test('marks that nest, overlap or sit side by side come back on the same words', async () => {
    const blocks = [
      para(['a ', B], ['b', { bold: true, italic: true }], [' c', I]),
      para(['all three', { bold: true, italic: true, strike: true }]),
      para(['a', B], ['b', I]),
      para(['a', I], ['b', B]),
      para(['a', I], ['b', { bold: true, italic: true }]),
      para(['a', { bold: true, italic: true }], ['b', B], ['c', I]),
      para(['struck', S], ['bold', B], ['both', { strike: true, bold: true }]),
      para('Done', ['!', B], 'yes'),
      para(['*', B], 'x'),
      para(['x', B], ['*', I]),
      para(['中文', B], '，', ['テスト', I], '。'),
      para(['Привет,', B], 'мир'),
      para(['مرحبا،', B], 'عالم'),
    ];
    for (const block of blocks) await sameParagraph(block);
  });

  test('marks over generated runs of words, spaces and punctuation always read back', async () => {
    // A fixed seed, so a failure names an input that fails again.
    let seed = 42;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const pieces = ['a', 'bc', ' ', '!', '.', ',', ':', '(', ')', '"', "'", '「', '」', '中', 'é', '-', '_', '*', '~', '#', '1', '$', '€'];
    const marks: Styles[] = [{}, B, I, S, { bold: true, italic: true }, { bold: true, strike: true }];
    let tried = 0;
    while (tried < 600) {
      const runs: [string, Styles][] = Array.from({ length: 2 + next(3) }, () => [
        Array.from({ length: 1 + next(3) }, () => pieces[next(pieces.length)]).join(''),
        marks[next(marks.length)],
      ]);
      const whole = runs.map(([t]) => t).join('');
      // Spaces at a paragraph's end show nothing and Markdown drops them; they are not what this is about.
      if (/\s$/.test(whole) || /^\s/.test(whole)) continue;
      tried++;
      await sameParagraph(para(...runs));
    }
  });

  test('every ASCII punctuation character, alone, doubled, at a line start or end, comes back as written', async () => {
    const punctuation = Array.from('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');
    expect(punctuation).toHaveLength(32);
    for (const c of punctuation) {
      const texts = [
        c, c + c, c + c + c, `${c} x`, `x ${c}`, `x${c}`, `${c}x`, `${c}x${c}`, `x${c}y`, `Total\n${c}`,
        `Total\n${c}${c}${c}`, `Total\n${c} x`, `1${c} x`, `12${c}`, `${c}1. x`, `a ${c} b ${c} c`, `${c}${c} x ${c}${c}`,
        `see https://example.com${c} now`, `see www.example.com${c} now`, `https://example.com/a${c}`, `&amp${c}`, `\\${c}`,
      ];
      for (const t of texts) await sameParagraph(para(t));
      // Beside a mark's edge, on either side.
      for (const runs of [[[`${c}x`, B], 'y'], ['y', [`x${c}`, B]], [[c, B], 'x'], ['x', [c, I]], [[`x${c}`, I], 'y']] as [string, Styles][][])
        await sameParagraph(para(...runs));
    }
  });
});

describe('what Markdown cannot say is counted', () => {
  test('a merged cell takes the first place it covers, so the cells after it stay in their columns', async () => {
    const merged = (value: string, colspan: number, rowspan: number) => ({ ...cell(value), props: { ...cell(value).props, colspan, rowspan } });
    const { markdown, losses } = await readableMarkdown(
      [
        {
          type: 'table',
          content: {
            type: 'tableContent',
            rows: [
              { cells: [merged('A', 2, 1), cell('C')] },
              { cells: [merged('D', 1, 2), cell('E'), cell('F')] },
              { cells: [cell('G'), cell('H')] },
            ],
          },
        },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe(['| A |   | C |', '| --- | --- | --- |', '| D | E | F |', '|   | G | H |', ''].join('\n'));
    expect(losses).toEqual({ mergedCells: 2, headerlessTable: 1 });
  });

  test("a header column, column widths, a cell's colour and alignment that differs down a column are counted", async () => {
    const coloured = { ...cell('b', 'right'), props: { ...cell('b', 'right').props, backgroundColor: 'red' } };
    const { markdown, losses } = await readableMarkdown(
      [
        {
          type: 'table',
          content: {
            type: 'tableContent',
            headerCols: 1,
            columnWidths: [120, null],
            rows: [{ cells: [cell('a', 'center'), coloured] }, { cells: [cell('c', 'left'), cell('d', 'right')] }],
          },
        },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe(['| a | b |', '| :---: | ---: |', '| c | d |', ''].join('\n'));
    expect(losses).toEqual({ headerlessTable: 1, headerColumn: 1, columnWidths: 1, alignment: 1, colours: 1 });
  });

  test('colours, underline, alignment, toggles and line breaks in a heading are counted, each kind once per place', async () => {
    const { losses } = await readableMarkdown(
      [
        { type: 'paragraph', props: { textColor: 'red' }, content: [text('red')] },
        { type: 'paragraph', props: { textAlignment: 'center' }, content: [text('centred')] },
        { type: 'paragraph', content: [text('under', { underline: true }), text('hi', { backgroundColor: 'yellow' } as never)] },
        { type: 'toggleListItem', content: [text('toggle')] },
        { type: 'heading', props: { level: 2, isToggleable: true }, content: [text('a\nb')] },
        { type: 'paragraph', content: [text('code\nspan', { code: true })] },
      ],
      { origin: ORIGIN },
    );
    expect(losses).toEqual({ colours: 2, alignment: 1, underline: 1, toggles: 2, lineBreaks: 2 });
  });

  test('a word that loses its mark is counted; a space or punctuation moved outside one is not', async () => {
    expect((await readableMarkdown([para('x', ['y', S])], { origin: ORIGIN })).losses).toEqual({});
    expect((await readableMarkdown([para(['Note:', B], 'Remember')], { origin: ORIGIN })).losses).toEqual({});
    // Code is one piece: bold ending on its backtick, with a letter after, cannot be read, so the bold goes.
    const lost = await readableMarkdown([para(['code', { code: true, bold: true }], 'x')], { origin: ORIGIN });
    expect(lost).toEqual({ markdown: '`code`x\n', losses: { formatting: 1 } });
  });

  test('an empty paragraph between blocks stays as a gap; the empty ones at the end are the room to type', async () => {
    const empty: ExportBlock = { type: 'paragraph', content: [] };
    const { markdown } = await readableMarkdown([para('a'), empty, para('b'), empty, empty], { origin: ORIGIN });
    expect(markdown).toBe('a\n\n&nbsp;\n\nb\n');
    expect(markdownToBlocks(markdown).map((b) => plain(b.content))).toEqual(['a', ' ', 'b']);
  });

  test('a numbered list restarted part way keeps its new first number', async () => {
    const n = (value: string, start?: number): ExportBlock => ({ type: 'numberedListItem', props: start === undefined ? {} : { start }, content: [text(value)] });
    const { markdown } = await readableMarkdown([n('one'), n('two'), n('five', 5), n('six'), n('ten', 10)], { origin: ORIGIN });
    expect(markdown).toBe(['1. one', '2. two', '', '5) five', '6) six', '', '10. ten', ''].join('\n'));
    const back = markdownToBlocks(markdown);
    expect(back.map((b) => [b.type, plain(b.content), b.props?.start])).toEqual([
      ['numberedListItem', 'one', undefined],
      ['numberedListItem', 'two', undefined],
      ['numberedListItem', 'five', 5],
      ['numberedListItem', 'six', undefined],
      ['numberedListItem', 'ten', 10],
    ]);
  });
});

describe('Import reads an export back', () => {
  test('the same blocks come back, the page link is still a page link, and the image becomes a file again', async () => {
    const { markdown } = await readableMarkdown(page, { origin: ORIGIN, image });
    const taken = takeInlineImages(markdown);
    expect(taken.images).toHaveLength(1);
    expect(taken.images[0].file.name).toBe('banner.png');
    expect(taken.images[0].file.type).toBe('image/png');
    const noted = withPendingNotes(taken.markdown);
    expect(noted).not.toContain('![');
    expect(noted).toContain('*Image not included: banner.png*');
    const placed = placeImages(taken.markdown, new Map([[taken.images[0].marker, 'atlas://file/newfile1']]));
    const back = markdownToBlocks(placed);
    expect(back.map((b) => b.type)).toEqual(['heading', 'paragraph', 'image', 'table']);
    expect(back[0].content).toEqual([text('Next steps')]);
    expect(back[1].content).toEqual([
      text('See '),
      { type: 'link', href: '/w/ws1/p/proj1/docs/doc2', content: [text('Brand guidelines')] },
      text(' first.'),
    ]);
    expect([...internalDocTargets(placed)]).toEqual(['doc2']);
    expect(back[2].props).toEqual({ url: 'atlas://file/newfile1', caption: '' });
    const rows = (back[3].content as { rows: { cells: unknown[] }[] }).rows;
    expect(rows.map((r) => r.cells)).toEqual([
      [[text('Task')], [text('Owner')], []],
      [
        [text('Venue | shortlist')],
        [],
        [text('Ask '), { type: 'mention', props: { memberId: 'k57038kx7rvk6w9cjnyanyxa6qn8cp8a', name: 'Alex Tester' } }, text(' '), text('today', { bold: true })],
      ],
    ]);
  });

  test('lists, quotes and code come back as they left', async () => {
    const blocks: ExportBlock[] = [
      { type: 'bulletListItem', content: [text('one')], children: [{ type: 'bulletListItem', content: [text('inner')] }] },
      { type: 'numberedListItem', content: [text('first')] },
      { type: 'checkListItem', props: { checked: false }, content: [text('to do')] },
      { type: 'quote', content: [text('Said once')] },
      { type: 'codeBlock', props: { language: 'ts' }, content: [text('let x = 1;\nlet y = 2;')] },
    ];
    const back = markdownToBlocks((await readableMarkdown(blocks, { origin: ORIGIN })).markdown);
    expect(back.map((b) => b.type)).toEqual(['bulletListItem', 'numberedListItem', 'checkListItem', 'quote', 'codeBlock']);
    expect(back[0].children?.[0]).toMatchObject({ type: 'bulletListItem', content: [text('inner')] });
    expect(back[4]).toMatchObject({ props: { language: 'ts' }, content: 'let x = 1;\nlet y = 2;' });
  });

  test('a data image that does not decode is left as it was', () => {
    const broken = '![x](data:image/png;base64,A)';
    expect(takeInlineImages(broken)).toEqual({ markdown: broken, images: [] });
  });

  test('an image whose caption has backticks is still taken', () => {
    const taken = takeInlineImages(`![\\\`npm\\\` install](${PNG} "steps.png")`);
    expect(taken.images.map((image) => image.file.name)).toEqual(['steps.png']);
  });

  test('an image written in a code block or a code span is an example and stays as it is', () => {
    const sample = ['```md', `![x](${PNG})`, '```', '', `Write \`![y](${PNG})\` to show one.`].join('\n');
    expect(takeInlineImages(sample)).toEqual({ markdown: sample, images: [] });
  });

  test('an SVG stays inline rather than becoming a file of the page', () => {
    const svg = '![x](data:image/svg+xml;base64,PHN2Zy8+)';
    expect(takeInlineImages(svg)).toEqual({ markdown: svg, images: [] });
  });
});

describe('importing a file that carries images', () => {
  const withImage = `# Plan\n\n![](${PNG} "banner.png")\n\nEnd.\n`;
  const answer = (docId: string, revision: number) => ({ docId, changed: true, revision, baseVersion: revision * 10 });
  /** The page an earlier import of this file left, as the library reads it. */
  const found = (sourceHash: string, revision: number, at = revision) => ({
    doc: { _id: 'd1', sourceHash, sourceRevision: at, sourceBaseVersion: at * 10 },
    revision,
    baseVersion: revision * 10,
  });
  const nothing = async () => undefined;

  test('a new page is made with a note for each image, under a hash of its own, then written with them', async () => {
    const importDocument = vi.fn().mockResolvedValueOnce(answer('d1', 1)).mockResolvedValueOnce(answer('d1', 2));
    const upload = vi.fn().mockResolvedValue('atlas://file/f1');
    const done = await importWithImages({ importDocument, upload, find: nothing }, { markdown: withImage, sourceHash: 'h' });
    expect(done).toEqual({ result: answer('d1', 2) });
    // No write to ask whether the page exists: the first write makes it, and says what is still to come.
    expect(importDocument).toHaveBeenCalledTimes(2);
    expect(importDocument.mock.calls[0][0]).toEqual({
      markdown: '# Plan\n\n*Image not included: banner.png*\n\nEnd.\n',
      sourceHash: 'h:images',
    });
    expect(upload).toHaveBeenCalledWith('d1', expect.objectContaining({ name: 'banner.png' }));
    expect(importDocument.mock.calls[1][0]).toEqual({
      markdown: '# Plan\n\n![](atlas://file/f1 "banner.png")\n\nEnd.\n',
      sourceHash: 'h',
      expectedRevision: 1,
      baseVersion: 10,
    });
  });

  test('the same file again, untouched since, writes nothing and uploads nothing', async () => {
    const importDocument = vi.fn();
    const upload = vi.fn();
    const done = await importWithImages(
      { importDocument, upload, find: async () => found('h', 2) },
      { markdown: withImage, sourceHash: 'h' },
    );
    expect(done).toEqual({ result: { docId: 'd1', changed: false, revision: 2, baseVersion: 20 } });
    expect(importDocument).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test('a page from this file that changed since writes nothing: the person is shown it first', async () => {
    const importDocument = vi.fn();
    const upload = vi.fn();
    for (const page of [found('h', 3, 2), found('older', 2)]) {
      const done = await importWithImages({ importDocument, upload, find: async () => page }, { markdown: withImage, sourceHash: 'h' });
      expect(done).toEqual({ existing: 'd1' });
    }
    expect(importDocument).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test('a page an earlier import left without its images is finished, not made again', async () => {
    const importDocument = vi.fn().mockResolvedValue(answer('d1', 2));
    const upload = vi.fn().mockResolvedValue('atlas://file/f1');
    const done = await importWithImages(
      { importDocument, upload, find: async () => found('h:images', 1) },
      { markdown: withImage, sourceHash: 'h' },
    );
    expect(done).toEqual({ result: answer('d1', 2) });
    expect(upload).toHaveBeenCalledWith('d1', expect.any(File));
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(importDocument.mock.calls[0][0]).toEqual({
      markdown: '# Plan\n\n![](atlas://file/f1 "banner.png")\n\nEnd.\n',
      sourceHash: 'h',
      expectedRevision: 1,
      baseVersion: 10,
    });
  });

  test('a page an earlier import left that someone has edited since is shown, not finished over their edit', async () => {
    const importDocument = vi.fn();
    const upload = vi.fn();
    const done = await importWithImages(
      { importDocument, upload, find: async () => found('h:images', 2, 1) },
      { markdown: withImage, sourceHash: 'h' },
    );
    expect(done).toEqual({ existing: 'd1' });
    expect(importDocument).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  test('when the library is too large to check, a pending page and a finished page still have different hashes', async () => {
    let saved: { sourceHash: string; markdown: string } | undefined;
    const importDocument = vi.fn(async (args: { sourceHash: string; markdown: string }) => {
      // Both servers leave an untouched page alone when its source hash has not changed.
      if (saved?.sourceHash === args.sourceHash) return { ...answer('d2', 1), changed: false };
      saved = args;
      return answer('d2', args.sourceHash === 'h' ? 2 : 1);
    });
    const steps = {
      importDocument,
      upload: async () => 'atlas://file/f1',
      find: async () => 'unknown' as const,
    };
    await importWithImages(steps, { markdown: withImage, sourceHash: 'h' });
    expect(saved?.markdown).toContain('![](atlas://file/f1 "banner.png")');
    expect(importDocument.mock.calls[1][0]).toMatchObject({ sourceHash: 'h', expectedRevision: 1, baseVersion: 10 });
  });

  test('a page past the lookup limit can finish after a failed upload', async () => {
    const importDocument = vi.fn()
      .mockResolvedValueOnce({ ...answer('d2', 1), changed: false })
      .mockResolvedValueOnce(answer('d2', 2));
    const steps = { importDocument, upload: async () => 'atlas://file/f1', find: async () => 'unknown' as const };
    expect(await importWithImages(steps, { markdown: withImage, sourceHash: 'h' })).toEqual({ result: answer('d2', 2) });
    expect(importDocument.mock.calls[0][0].sourceHash).toBe('h:images');
  });

  test('replacing a page uploads to it first and writes it once, without looking it up again', async () => {
    const importDocument = vi.fn().mockResolvedValue(answer('d9', 5));
    const upload = vi.fn().mockResolvedValue('atlas://file/f2');
    const find = vi.fn();
    await importWithImages(
      { importDocument, upload, find },
      { markdown: withImage, sourceHash: 'h' },
      { docId: 'd9', expectedRevision: 4, baseVersion: 40 },
    );
    expect(find).not.toHaveBeenCalled();
    expect(upload).toHaveBeenCalledWith('d9', expect.any(File));
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(importDocument.mock.calls[0][0]).toEqual({
      markdown: '# Plan\n\n![](atlas://file/f2 "banner.png")\n\nEnd.\n',
      sourceHash: 'h',
      expectedRevision: 4,
      baseVersion: 40,
    });
  });

  test('when an upload fails the new page keeps its notes and the failure is reported', async () => {
    const importDocument = vi.fn().mockResolvedValue(answer('d1', 1));
    const upload = vi.fn().mockRejectedValue(new Error('offline'));
    const done = await importWithImages({ importDocument, upload, find: nothing }, { markdown: withImage, sourceHash: 'h' });
    expect(done).toEqual({ result: answer('d1', 1), failed: new Error('offline') });
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(importDocument.mock.calls[0][0].markdown).toContain('*Image not included: banner.png*');
  });

  test('a file without images is one plain import', async () => {
    const importDocument = vi.fn().mockResolvedValue(answer('d1', 1));
    const upload = vi.fn();
    const find = vi.fn();
    await importWithImages({ importDocument, upload, find }, { markdown: '# Plan\n', sourceHash: 'h' });
    expect(importDocument).toHaveBeenCalledWith({ markdown: '# Plan\n', sourceHash: 'h' });
    expect(upload).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  test(`more than ${MAX_IMPORT_IMAGES} images are refused before anything is read or sent`, async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => `![](${PNG} "i${i}.png")`).join('\n\n');
    const importDocument = vi.fn();
    const upload = vi.fn();
    const find = vi.fn();
    await expect(
      importWithImages({ importDocument, upload, find }, { markdown: many(MAX_IMPORT_IMAGES + 1), sourceHash: 'h' }),
    ).rejects.toThrow(tooManyImages(MAX_IMPORT_IMAGES + 1));
    expect(tooManyImages(201)).toBe('This file has 201 images. Import takes up to 200 at a time.');
    expect([importDocument, upload, find].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    // Exactly the limit goes ahead.
    const done = await importWithImages(
      { importDocument, upload, find: async () => found('h', 1) },
      { markdown: many(MAX_IMPORT_IMAGES), sourceHash: 'h' },
    );
    expect(done).toMatchObject({ result: { changed: false } });
  });

  test('more text than a server takes is refused before anything is read or sent', async () => {
    expect(tooMuchText('a'.repeat(900_000))).toBe(false);
    expect(tooMuchText('a'.repeat(900_001))).toBe(true);
    // Under the character limit, over what the core reads in one call (2 MiB) once sent as UTF-8.
    expect(tooMuchText('中'.repeat(700_000))).toBe(true);
    // Blocks travel as they are, and the servers count the characters of their JSON.
    const blocks = JSON.stringify([{ type: 'paragraph', content: [{ type: 'text', text: '"'.repeat(440_000) }] }]);
    expect(blocks.length).toBeLessThan(900_000);
    expect(tooMuchText(blocks, blocks)).toBe(false);
    expect(tooMuchText(`${blocks}${'x'.repeat(900_000 - blocks.length + 1)}`, blocks)).toBe(true);
    const importDocument = vi.fn();
    const upload = vi.fn();
    const find = vi.fn();
    for (const markdown of [`# Long\n\n${'a'.repeat(900_001)}`, `# Long\n\n${'中'.repeat(700_000)}\n\n![](${PNG})`]) {
      await expect(importWithImages({ importDocument, upload, find }, { markdown, sourceHash: 'h' })).rejects.toThrow(
        TOO_MUCH_TEXT,
      );
    }
    expect([importDocument, upload, find].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
  });

  test('an image is measured as the address it will get, so one large image does not make the text too long', async () => {
    const big = `![](data:image/png;base64,${'A'.repeat(1_200_000)} "big.png")`;
    const importDocument = vi.fn();
    const done = await importWithImages(
      { importDocument, upload: vi.fn(), find: async () => found('h', 1) },
      { markdown: `# Big\n\n${big}\n`, sourceHash: 'h' },
    );
    expect(done).toMatchObject({ result: { changed: false } });
  });

  test('the same file again, untouched since, is up to date rather than a conflict', () => {
    const latest = { doc: { sourceHash: 'h', sourceRevision: 2, sourceBaseVersion: 20 }, revision: 2, baseVersion: 20 };
    expect(alreadyImported(latest, 'h')).toBe(true);
    expect(alreadyImported(latest, 'other')).toBe(false);
    expect(alreadyImported({ ...latest, revision: 3 }, 'h')).toBe(false);
    expect(alreadyImported({ ...latest, baseVersion: 21 }, 'h')).toBe(false);
  });

  test('a note for a pending image names it, escaped, and falls back to its caption', () => {
    expect(withPendingNotes('![](atlas-import-image-1 "a_b*.png")')).toBe('*Image not included: a\\_b\\*.png*');
    expect(withPendingNotes('![The mark](atlas-import-image-2)')).toBe('*Image not included: The mark*');
    expect(withPendingNotes('![](atlas-import-image-3)')).toBe('*Image not included: an image*');
    expect(markdownToBlocks(withPendingNotes('![](atlas-import-image-1 "a_b*.png")'))[0].content).toEqual([
      text('Image not included: a_b*.png', { italic: true }),
    ]);
  });
});

describe('what a downloaded page keeps on import', () => {
  test('each copy of an image takes space in the file, even when the bytes need only one read', async () => {
    const read = vi.fn(async () => PNG);
    const copy = { type: 'image', props: { url: 'atlas://file/one', name: 'one.png' } };
    const { markdown, losses } = await readableMarkdown([copy, copy], { origin: ORIGIN, image: read, budget: PNG.length });
    expect(read).toHaveBeenCalledTimes(1);
    expect(takeInlineImages(markdown).images).toHaveLength(1);
    expect(losses).toEqual({ images: 1 });
  });

  test('repeated images and images already in the page as data share the import limit', async () => {
    const copies = Array.from({ length: 201 }, (_, i) => ({
      type: 'image', props: { url: i % 2 ? PNG : 'atlas://file/one', name: 'one.png' },
    }));
    const { markdown, losses } = await readableMarkdown(copies, { origin: ORIGIN, image: async () => PNG });
    expect(takeInlineImages(markdown).images).toHaveLength(MAX_IMPORT_IMAGES);
    expect(losses).toEqual({ images: 1 });
  });

  test('examples of image syntax in code stay literal, including a link that looks like a marker', () => {
    const sample = ['```md', '![example](atlas-import-image-1)', '```', '', '``` `` ```', ''].join('\n');
    const taken = takeInlineImages(sample + `\n![Plan](${PNG})`);
    expect(taken.images).toHaveLength(1);
    expect(placeImages(taken.markdown, new Map([[taken.images[0].marker, 'atlas://file/new']]))).toBe(
      sample + '\n![Plan](atlas://file/new)',
    );
  });

  test('a real image next to a code example cannot change a link in that example, even during upload', async () => {
    const sample = '`![example](atlas-import-image-1)`';
    const importDocument = vi.fn().mockResolvedValue({ docId: 'd', revision: 1, baseVersion: 1, changed: true });
    await importWithImages(
      { importDocument, upload: async () => 'atlas://file/new', find: async () => undefined },
      { markdown: `${sample}\n\n![Plan](${PNG})`, sourceHash: 'h' },
    );
    for (const [call] of importDocument.mock.calls) expect(call.markdown).toContain(sample);
  });

  test('ordinary markup examples stay text, including in the label of a link with character references', async () => {
    const label = '<Widget> & [one] \\ **two**';
    for (const href of ['https://example.org/?q=a&amp;b=c', 'https://example.org/a (v1)?q=<tag>', 'https://example.org/\\path\\']) {
      const link = { type: 'link', href, content: [text(label)] };
      const { blocks } = await readBack([{ type: 'paragraph', content: [link] }]);
      expect(blocks[0].content).toEqual([link]);
    }
  });

  test('literal language examples cannot turn a code block into a stored block', async () => {
    const { blocks, losses } = await readBack([{ type: 'codeBlock', props: { language: 'atlas-block example' }, content: 'notes' }]);
    expect(blocks[0]).toMatchObject({ type: 'codeBlock', content: 'notes' });
    expect(losses.formatting).toBe(1);
  });

  test('a file name and its caption both survive as text when the file cannot travel', async () => {
    const { markdown } = await readBack([{ type: 'file', props: { url: 'atlas://file/one', name: 'notes.txt', caption: 'Read this first' } }]);
    expect(markdown).toContain('notes.txt');
    expect(markdown).toContain('Read this first');
  });

  test('short table cells and plain text runs from a blocks import keep their content', async () => {
    const { markdown } = await readBack([
      { type: 'paragraph', content: ['Part ', text('one')] },
      { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Name', ['Notes']] }, { cells: ['Ada', 'Active'] }] } },
    ]);
    expect(markdown).toBe('Part one\n\n| Name | Notes |\n| --- | --- |\n| Ada | Active |\n');
  });
});

test('Markdown keeps a literal title, even with trailing hashes, and the first heading in the body', () => {
  const title = 'How to use <Widget> & **stars** in C:\\work ##';
  const body = '## First heading\n';
  const exported = `${markdownHeading(title)}\n\n${body}`;
  expect(parseImportedDocument(exported, 'guide.md')).toEqual({ title, markdown: body });
  expect(plain(markdownToBlocks(exported)[0].content)).toBe(title);
});

test('a full length paragraph fits back into Import without an extra newline', async () => {
  const body = 'a'.repeat(900_000);
  const { markdown } = await readableMarkdown([{ type: 'paragraph', content: body }], { origin: ORIGIN });
  expect(markdown.length).toBe(900_000);
  expect(markdown).toBe(body);
  expect(tooMuchText(markdown)).toBe(false);
  expect(tooMuchText(body.slice(1) + '\n')).toBe(false);
  expect(tooMuchText(body + '\n')).toBe(true);
  expect(tooMuchText(body.slice(1) + '\r\n')).toBe(true);
  expect(tooMuchText(body.slice(1) + '🌊')).toBe(true);
});

test('the export warns about a headerless table and a restart at one', async () => {
  const { losses } = await readableMarkdown([
    { type: 'numberedListItem', content: 'First' },
    { type: 'numberedListItem', props: { start: 1 }, content: 'Again' },
    page[3],
  ], { origin: ORIGIN });
  expect(losses).toEqual({ headerlessTable: 1, listRestart: 1 });
});

test('a second download uses the attachment name when the imported image has only a caption', async () => {
  const [block] = markdownToBlocks('![View](atlas://file/f1 "a.png")');
  const { markdown } = await readableMarkdown([block], {
    origin: ORIGIN, image: async () => PNG, fileName: (url) => url === 'atlas://file/f1' ? 'a.png' : undefined,
  });
  expect(takeInlineImages(markdown).images[0].file.name).toBe('a.png');
});

test('two refusals at image 200 leave 199 linked files and the retry uses them once', async () => {
  const file = { markdown: Array.from({ length: 200 }, (_, i) => `![](${PNG} "${i + 1}.png")`).join('\n\n'), sourceHash: 'large' };
  let revision = 0;
  let saved = { markdown: '', sourceHash: '' };
  const attachments: { storageId: string }[] = [];
  let refusals = 0;
  const steps = {
    find: async () => revision ? {
      doc: { _id: 'page', sourceHash: saved.sourceHash, sourceRevision: revision, sourceBaseVersion: revision },
      revision, baseVersion: revision, attachments,
    } : undefined,
    importDocument: async (args: typeof saved) => {
      saved = args;
      revision++;
      return { docId: 'page', changed: true, revision, baseVersion: revision };
    },
    upload: vi.fn(async (_id: string, image: File) => {
      if (image.name === '200.png' && refusals++ < 2) throw new Error('Try again');
      if (attachments.length === 500) throw new Error('Too many files');
      const storageId = 'f' + (attachments.length + 1);
      attachments.push({ storageId });
      return 'atlas://file/' + storageId;
    }),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await importWithImages(steps, file)).toMatchObject({ failed: new Error('Try again') });
    expect(attachments).toHaveLength(199);
    expect(saved.markdown.match(/atlas:\/\/file\//g)).toHaveLength(199);
    expect(saved.markdown).toContain('Image not included: 200.png');
  }
  expect(await importWithImages(steps, file)).toMatchObject({ result: { changed: true } });
  expect(attachments).toHaveLength(200);
  expect(steps.upload).toHaveBeenCalledTimes(202);
  expect(saved.markdown).toContain('![](atlas://file/f200 "200.png")');
  expect(saved.sourceHash).toBe(file.sourceHash);
});

test.each(['write', 'replace'])('a failed %s detaches only the new uploads', async (mode) => {
  const file = { markdown: `![](${PNG})\n\n![](${PNG})`, sourceHash: 'h' };
  const detach = vi.fn().mockResolvedValue(undefined);
  const steps = {
    find: async () => undefined,
    importDocument: vi.fn().mockResolvedValueOnce({ docId: 'page', changed: true, revision: 1, baseVersion: 2 })
      .mockRejectedValue(new Error('Write refused')),
    upload: vi.fn().mockResolvedValueOnce('atlas://file/a').mockRejectedValue(new Error('Upload refused')),
    detach,
  };
  if (mode === 'replace') {
    await expect(importWithImages(steps, file, { docId: 'page', expectedRevision: 1, baseVersion: 2 })).rejects.toThrow('Upload refused');
    expect(steps.importDocument).not.toHaveBeenCalled();
  } else {
    expect(await importWithImages(steps, file)).toHaveProperty('failed');
  }
  expect(detach).toHaveBeenCalledExactlyOnceWith('page', 'atlas://file/a');
});

test('when another import finishes first, only this import’s upload is detached', async () => {
  const result = { docId: 'page', changed: false, revision: 2, baseVersion: 2 };
  const detach = vi.fn().mockResolvedValue(undefined);
  const steps = {
    find: async () => undefined,
    importDocument: vi.fn().mockResolvedValueOnce({ ...result, changed: true, revision: 1 }).mockResolvedValue(result),
    upload: async () => 'atlas://file/late',
    detach,
  };
  expect(await importWithImages(steps, { markdown: `![](${PNG})`, sourceHash: 'h' })).toEqual({ result });
  expect(detach).toHaveBeenCalledExactlyOnceWith('page', 'atlas://file/late');
});

test('a retry after a lost upload reply reuses matching bytes once per image', async () => {
  const file = { markdown: `![](${PNG} "a.png")\n\n![](${PNG} "b.png")`, sourceHash: 'h' };
  const stored: File[] = [];
  let saved = { markdown: '', sourceHash: '' };
  let revision = 0;
  const steps = {
    find: async () => revision ? {
      doc: { _id: 'page', sourceHash: saved.sourceHash, sourceRevision: revision, sourceBaseVersion: revision },
      revision, baseVersion: revision,
      attachments: stored.map((f, i) => ({ storageId: String(i), size: f.size })),
    } : undefined,
    importDocument: async (args: typeof saved) => {
      saved = args;
      revision++;
      return { docId: 'page', changed: true, revision, baseVersion: revision };
    },
    upload: async (_id: string, image: File) => {
      stored.push(image);
      if (stored.length === 2) throw new Error('Reply lost');
      return 'atlas://file/' + (stored.length - 1);
    },
    read: (id: string) => stored[Number(id)].arrayBuffer(),
  };
  expect(await importWithImages(steps, file)).toHaveProperty('failed');
  expect(stored).toHaveLength(2);
  expect(await importWithImages(steps, file)).toMatchObject({ result: { changed: true } });
  expect(stored).toHaveLength(2);
  expect(saved.markdown).toBe('![](atlas://file/0 "a.png")\n\n![](atlas://file/1 "b.png")');
});

test.each([false, true])('a retry checks the bytes and uploads only the missing image (replace: %s)', async (replace) => {
  const file = { markdown: '![](data:image/png;base64,QQ==)\n\n![](data:image/png;base64,Qg==)', sourceHash: 'h' };
  const importDocument = vi.fn().mockResolvedValue({ docId: 'page', changed: true, revision: 2, baseVersion: 2 });
  const upload = vi.fn().mockResolvedValue('atlas://file/new');
  const attachments = [{ storageId: 'unknown', size: null }, { storageId: 'other', size: 1 }, { storageId: 'b', size: 1 }];
  const steps = {
    find: async () => ({
      doc: { _id: 'page', sourceHash: 'h:images', sourceRevision: 1, sourceBaseVersion: 1 },
      revision: 1, baseVersion: 1, attachments,
    }),
    read: async (id: string) => {
      expect(id).not.toBe('unknown');
      return new TextEncoder().encode(id === 'b' ? 'B' : 'C').buffer;
    },
    importDocument, upload,
  };
  const reviewed = { docId: 'page', expectedRevision: 1, baseVersion: 1, attachments };
  await importWithImages(steps, file, replace ? reviewed : undefined);
  expect(upload).toHaveBeenCalledOnce();
  expect(importDocument.mock.calls[0][0].markdown).toBe('![](atlas://file/new)\n\n![](atlas://file/b)');
});
