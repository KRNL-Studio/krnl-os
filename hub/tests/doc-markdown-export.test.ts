// Download Markdown writes Markdown a person can open anywhere (F13): a table is a GFM table, an image travels
// inside the file, a link to another page has no machine address in it, and Import reads it back as it left.
import { readFileSync } from 'node:fs';
import { describe, expect, test, vi } from 'vitest';
import { blocksToMarkdown, markdownToBlocks } from '../convex/lib/blocknote';
import { internalDocTargets } from '../convex/lib/knowledge';
import { readableMarkdown, relativePageLink, type ExportBlock } from '../src/docs/markdownExport';
import {
  alreadyImported,
  importWithImages,
  placeImages,
  takeInlineImages,
  withoutPendingImages,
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
    const { markdown, left } = await readableMarkdown(page, { origin: ORIGIN, image });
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
    expect(left).toBe(0);
  });

  test('the stored form of the same page is the lossless fence a person cannot read', () => {
    // What Download Markdown wrote before: the reason for this module.
    expect(blocksToMarkdown(page)).toContain('```atlas-block');
  });

  test('an image whose bytes cannot be read is named, and counted for the warning', async () => {
    const { markdown, left } = await readableMarkdown(page, { origin: ORIGIN, image: async () => undefined });
    expect(markdown).toContain('*Image not included: banner.png*');
    expect(left).toBe(1);
  });

  test('a web image keeps its address; a file other than an image is named, not inlined', async () => {
    const { markdown, left } = await readableMarkdown(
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
    // Only the page's own images count for the warning: other files are named in the text by design.
    expect(left).toBe(0);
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
    expect(unread.left).toBe(1);
  });

  test('images past the size budget are named instead, later ones first', async () => {
    const blocks: ExportBlock[] = [
      { type: 'image', props: { url: 'atlas://file/one', name: 'one.png' } },
      { type: 'image', props: { url: 'atlas://file/two', name: 'two.png' } },
    ];
    const { markdown, left } = await readableMarkdown(blocks, { origin: ORIGIN, image: async () => PNG, budget: PNG.length });
    expect(markdown).toBe(`![](${PNG} "one.png")\n\n*Image not included: two.png*\n`);
    expect(left).toBe(1);
  });

  test("a database view links to the database from the root; a live app page is named", async () => {
    const { markdown } = await readableMarkdown(
      [
        { type: 'databaseView', props: { databaseName: 'Venues', viewName: 'Table', url: '/w/ws1/p/p1/databases/db1?view=v1' } },
        { type: 'appPage', props: { pageId: 'ap1' } },
      ],
      { origin: ORIGIN },
    );
    expect(markdown).toBe('[Venues · Table](/w/ws1/p/p1/databases/db1?view=v1)\n\n*Not included: an app page*\n');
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
    expect(markdown).toContain('| `a \\| b` | [query](https://example.com/?q=a\\|b) | https://example.com/?q=a%7Cb |');
    const rows = (markdownToBlocks(markdown)[0].content as { rows: { cells: unknown[] }[] }).rows;
    expect(rows[1].cells).toHaveLength(3);
    expect(rows[1].cells[0]).toEqual([text('a | b', { code: true })]);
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
      ['see https://example.com&ast; now', '', '&#32;&#32;&#32;&#32;indented, not code', '', '0. zero', '1. one', ''].join('\n'),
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

describe('Import reads an export back', () => {
  test('the same blocks come back, the page link is still a page link, and the image becomes a file again', async () => {
    const { markdown } = await readableMarkdown(page, { origin: ORIGIN, image });
    const taken = takeInlineImages(markdown);
    expect(taken.images).toHaveLength(1);
    expect(taken.images[0].file.name).toBe('banner.png');
    expect(taken.images[0].file.type).toBe('image/png');
    expect(withoutPendingImages(taken.markdown)).not.toContain('![');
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

  const noSource = new Error('The source no longer exists');
  const missing = (error: unknown) => error === noSource;

  test('a new page is made without its images, then written again with them under the real hash', async () => {
    const importDocument = vi
      .fn()
      .mockRejectedValueOnce(noSource)
      .mockResolvedValueOnce(answer('d1', 1))
      .mockResolvedValueOnce(answer('d1', 2));
    const upload = vi.fn().mockResolvedValue('atlas://file/f1');
    const { result, failed } = await importWithImages(
      { importDocument, upload, missing },
      { markdown: withImage, sourceHash: 'h' },
    );
    expect(failed).toBeUndefined();
    expect(result).toEqual(answer('d1', 2));
    // First the file is offered to a page already imported from it; with versions given nothing new is made.
    expect(importDocument.mock.calls[0][0]).toEqual({
      markdown: '# Plan\n\n\n\nEnd.\n',
      sourceHash: 'h',
      expectedRevision: 0,
      baseVersion: 0,
    });
    expect(importDocument.mock.calls[1][0]).toEqual({ markdown: '# Plan\n\n\n\nEnd.\n', sourceHash: 'h:images' });
    expect(upload).toHaveBeenCalledWith('d1', expect.objectContaining({ name: 'banner.png' }));
    expect(importDocument.mock.calls[2][0]).toEqual({
      markdown: '# Plan\n\n![](atlas://file/f1 "banner.png")\n\nEnd.\n',
      sourceHash: 'h',
      expectedRevision: 1,
      baseVersion: 10,
    });
  });

  test('the same file again, untouched since, is unchanged: nothing is made, uploaded or written', async () => {
    const unchanged = { ...answer('d1', 2), changed: false };
    const importDocument = vi.fn().mockResolvedValueOnce(unchanged);
    const upload = vi.fn();
    const { result } = await importWithImages({ importDocument, upload, missing }, { markdown: withImage, sourceHash: 'h' });
    expect(result).toBe(unchanged);
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  test('a page from this source that changed since is a conflict, and nothing is made', async () => {
    const changed = new Error('conflict on d1');
    const importDocument = vi.fn().mockRejectedValueOnce(changed);
    const upload = vi.fn();
    await expect(
      importWithImages({ importDocument, upload, missing }, { markdown: withImage, sourceHash: 'h' }),
    ).rejects.toBe(changed);
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  test('replacing a page uploads to it first and writes it once', async () => {
    const importDocument = vi.fn().mockResolvedValue(answer('d9', 5));
    const upload = vi.fn().mockResolvedValue('atlas://file/f2');
    await importWithImages(
      { importDocument, upload, missing },
      { markdown: withImage, sourceHash: 'h' },
      { docId: 'd9', expectedRevision: 4, baseVersion: 40 },
    );
    expect(upload).toHaveBeenCalledWith('d9', expect.any(File));
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(importDocument.mock.calls[0][0]).toEqual({
      markdown: '# Plan\n\n![](atlas://file/f2 "banner.png")\n\nEnd.\n',
      sourceHash: 'h',
      expectedRevision: 4,
      baseVersion: 40,
    });
  });

  test('when an upload fails the new page is kept and the failure is reported', async () => {
    const importDocument = vi.fn().mockRejectedValueOnce(noSource).mockResolvedValue(answer('d1', 1));
    const upload = vi.fn().mockRejectedValue(new Error('offline'));
    const { result, failed } = await importWithImages(
      { importDocument, upload, missing },
      { markdown: withImage, sourceHash: 'h' },
    );
    expect(result.docId).toBe('d1');
    expect(failed).toEqual(new Error('offline'));
    expect(importDocument).toHaveBeenCalledTimes(2);
  });

  test('a file without images is one plain import', async () => {
    const importDocument = vi.fn().mockResolvedValue(answer('d1', 1));
    const upload = vi.fn();
    await importWithImages({ importDocument, upload, missing }, { markdown: '# Plan\n', sourceHash: 'h' });
    expect(importDocument).toHaveBeenCalledWith({ markdown: '# Plan\n', sourceHash: 'h' });
    expect(upload).not.toHaveBeenCalled();
  });

  test('the same file again, untouched since, is up to date rather than a conflict', () => {
    const latest = { doc: { sourceHash: 'h', sourceRevision: 2, sourceBaseVersion: 20 }, revision: 2, baseVersion: 20 };
    expect(alreadyImported(latest, 'h')).toBe(true);
    expect(alreadyImported(latest, 'other')).toBe(false);
    expect(alreadyImported({ ...latest, revision: 3 }, 'h')).toBe(false);
    expect(alreadyImported({ ...latest, baseVersion: 21 }, 'h')).toBe(false);
    const source = readFileSync(new URL('../src/knowledge/ImportDocument.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/if \(alreadyImported\(current, file\.sourceHash\)\)/);
  });
});

test('Download Markdown and Copy as Markdown use the readable form; Download JSON keeps the stored one', () => {
  const source = readFileSync(new URL('../src/docs/DocPage.tsx', import.meta.url), 'utf8');
  const markdown = source.slice(source.indexOf('const exportMarkdown'), source.indexOf('const exportJson'));
  const json = source.slice(source.indexOf('const exportJson'), source.indexOf('const exportJson') + 400);
  expect(markdown).toContain('await readableExport({ docId: doc._id, images: !copy })');
  expect(json).toContain('await exportPage({ docId: doc._id })');
});
