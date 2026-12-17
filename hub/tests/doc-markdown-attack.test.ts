// Inputs a reviewer chose to break the readable Markdown export (src/docs/markdownExport.ts), read back by Import
// (convex/lib/blocknote.ts markdownToBlocks). Each one failed before the fix. The contract: the same blocks, in the
// same nesting, with the same text (bar trailing spaces) and the same bold, italic and strikethrough on letters,
// unless the export counted that kind of thing as left out.
import { describe, expect, test } from 'vitest';
import { markdownToBlocks } from '../convex/lib/blocknote';
import { readableMarkdown, type ExportBlock } from '../src/docs/markdownExport';

const ORIGIN = 'http://127.0.0.1:47000';
type Styles = Record<string, boolean>;
type Node = { type: string; text?: string; styles?: Styles; content?: unknown };
const B = { bold: true };
const CODE = { code: true };
const text = (value: string, styles: Styles = {}) => ({ type: 'text', text: value, styles });
const para = (...runs: (string | [string, Styles])[]): ExportBlock => ({
  type: 'paragraph',
  content: runs.map((run) => (typeof run === 'string' ? text(run) : text(run[0], run[1]))),
});

const empty = (): ExportBlock => ({ type: 'paragraph', content: [] });
const bullet = (value: string, children: ExportBlock[] = []): ExportBlock => ({
  type: 'bulletListItem',
  content: value ? [text(value)] : [],
  children,
});
const numbered = (value: string, props: Record<string, unknown> = {}): ExportBlock => ({
  type: 'numberedListItem',
  props,
  content: value ? [text(value)] : [],
});

/** The marks the contract is about. */
const MARK_NAMES = ['bold', 'italic', 'strike'];
function chars(content: unknown): { ch: string; marks: string }[] {
  const out: { ch: string; marks: string }[] = [];
  for (const node of (Array.isArray(content) ? content : []) as Node[]) {
    if (node.type === 'text')
      for (const ch of Array.from(node.text ?? '')) out.push({ ch, marks: MARK_NAMES.filter((m) => node.styles?.[m]).join('+') });
    else if (node.type === 'link') out.push(...chars(node.content));
    else if (node.type === 'mention') out.push(...Array.from(`@${(node as { props?: { name?: string } }).props?.name ?? ''}`, (ch) => ({ ch, marks: '' })));
  }
  return out;
}
const plain = (content: unknown) => chars(content).map((c) => c.ch).join('');
const wordMarks = (content: unknown) => chars(content).filter((c) => /[\p{L}\p{N}]/u.test(c.ch)).map((c) => `${c.ch}:${c.marks}`);

type Cell = unknown[] | { content?: unknown[] };
function tableText(content: unknown): string {
  const rows = (content as { rows?: { cells: Cell[] }[] })?.rows ?? [];
  return rows.map((row) => row.cells.map((c) => plain(Array.isArray(c) ? c : c.content)).join(' | ')).join('\n');
}

/** What the contract compares: kind, text (bar trailing whitespace), marks on letters and digits, nesting. */
function shape(blocks: ExportBlock[], marks: boolean): unknown[] {
  return blocks.map((b) => {
    const code = b.type === 'codeBlock';
    const raw =
      b.type === 'table'
        ? tableText(b.content)
        : typeof b.content === 'string'
          ? b.content
          : code && Array.isArray(b.content)
            ? (b.content as Node[]).map((n) => n.text ?? '').join('')
            : plain(b.content);
    return {
      type: b.type,
      text: code ? raw : raw.replace(/\s+$/u, ''),
      ...(marks && Array.isArray(b.content) && !code ? { marks: wordMarks(b.content) } : {}),
      children: shape(b.children ?? [], marks),
    };
  });
}

/** Every block in page order, with no nesting: what is left when the indents were counted as lost. */
type Shape = { children: Shape[] };
const flatten = (shapes: unknown[]): unknown[] =>
  (shapes as Shape[]).flatMap(({ children, ...rest }) => [rest, ...flatten(children)]);

async function roundTrip(blocks: ExportBlock[]) {
  const { markdown, losses } = await readableMarkdown(blocks, { origin: ORIGIN });
  const back = markdownToBlocks(markdown) as unknown as ExportBlock[];
  const keepMarks = !losses.formatting;
  const seen = (shapes: unknown[]) => (losses.indents ? flatten(shapes) : shapes);
  expect(seen(shape(back, keepMarks)), `written as ${JSON.stringify(markdown)}, losses ${JSON.stringify(losses)}`).toEqual(
    seen(shape(blocks, keepMarks)),
  );
  return { markdown, losses };
}

describe('web addresses next to what the exporter writes after them', () => {
  test('1. an address at the end of a line, then Shift+Enter', async () => {
    // The break is written as a backslash at the line's end. GFM's literal autolink (micromark tokenizer) takes
    // every non-space character of the path, so the backslash joins the link: text gains "\".
    await roundTrip([para('Docs: https://example.com\nSlack: #team')]);
  });

  test('2. a www address at the end of a line, then Shift+Enter', async () => {
    // Same as 1 for the www form: the domain ends at "\" (punctuation), the path then swallows it.
    await roundTrip([para('www.example.com\nOpen it daily')]);
  });

  test('3. an address followed by "?!"', async () => {
    // "?" is not in ENTITY, so the address is written raw and "!" escaped: "https://example.com?\!".
    // The autolink's trail check at "?" meets "\" (not trailing punctuation), so "?\" joins the link.
    await roundTrip([para('Did you see https://example.com?!')]);
  });

  test('4. a www address in brackets followed by "!"', async () => {
    // ")" is not in ENTITY: "(www.example.com)\!". With no open "(" in the path, ")" is checked as trail,
    // meets "\" and is consumed, and the backslash with it.
    await roundTrip([para('(more at www.example.com)!')]);
  });

  test('5. a www address followed by "!!"', async () => {
    // The first "!" becomes "&excl;", the second "\!". Trail at "&" sees "&excl;" then "\" (not trail), so the
    // reference and the backslash both stay inside the link as raw text.
    await roundTrip([para('Visit www.example.com!!')]);
  });

  test('6. an address, then a bold word with no space', async () => {
    // "https://example.com/**docs**": the path takes "**docs" (the "**" is not at the end), the last "**" is
    // trimmed as trail and left with no opener. Text gains four asterisks, "docs" loses bold.
    await roundTrip([para('See https://example.com/', ['docs', B])]);
  });

  test('7. a bold address, then the rest of the path in plain text', async () => {
    // "**https://example.com**/pricing": "**/" is mid-path, so the closing run joins the link and the opening
    // run is left as text.
    await roundTrip([para(['https://example.com', B], '/pricing')]);
  });

  test('8. a bold address followed by "!"', async () => {
    // "**https://example.com**\!": the trail check at "*" meets "\" and fails, so "**\" joins the link.
    await roundTrip([para('Visit ', ['https://example.com', B], '!')]);
  });

  test('9. an address followed by inline code', async () => {
    // "https://example.com/`v2`": backticks are path characters to the autolink, which is tried before the code
    // span, so the code's backticks become link text.
    await roundTrip([para('Clone https://example.com/', ['v2', CODE])]);
  });

  test('10. a bold address ending in "!", right after Chinese text', async () => {
    // Inside the bold node escape() writes "<https://example.com>\!". The opener cannot sit between "问" and "<",
    // so marked() takes the bold off the "<" piece and opens it after "<": "<**https://example.com>\!**". The angle
    // autolink is split, "<" stays literal and ">\" joins a literal autolink.
    await roundTrip([para('请访问', ['https://example.com!', B])]);
  });
});

describe('addresses GFM links that the exporter does not recognise, or the other way round', () => {
  test('11. a capitalised scheme, as a phone types it at a sentence start', async () => {
    // BARE_URL is case-sensitive, so "#" is escaped. micromark lower-cases the scheme ("Https" is http), links
    // it, and keeps "\#" raw in the link text.
    await roundTrip([para('Https://example.com/docs#setup is the guide')]);
  });

  test('12. a www address in capitals', async () => {
    // BARE_URL wants lowercase "www."; micromark's www prefix takes W or w. "\_" leaks into the link text.
    await roundTrip([para('WWW.EXAMPLE.COM/A_B')]);
  });

  test('13. an address straight after an underscore', async () => {
    // \b fails between "_" and "h", so the exporter escapes the address. micromark only needs a non-letter
    // before "h" ("_" from the escape), so it links "https://example.com/a\_b" with the backslash.
    await roundTrip([para('prod_https://example.com/a_b')]);
  });

  test('14. a www address in quotation marks with a dunder path', async () => {
    // The exporter leaves the address raw (BARE_URL matches after '"'). micromark links www only after space,
    // "(", "*", "_", "[", "]" or "~", so here "__init__" is read as strong emphasis: underscores lost, bold gained.
    await roundTrip([para('Open "www.example.com/__init__.py" first')]);
  });

  test('15. an IPv6 address the autolink refuses', async () => {
    // micromark refuses an http literal whose host starts with punctuation ("["), so the raw "__debug__" left by
    // the exporter becomes strong emphasis.
    await roundTrip([para('Open http://[::1]:8000/__debug__/ locally')]);
  });

  test('16. a pasted link whose text is its address, with a dunder path', async () => {
    // Inside a link label micromark never makes a literal autolink (previousUnbalanced), but escape() still
    // leaves the address raw, so "__init__" in the label becomes strong.
    const url = 'https://github.com/acme/app/blob/main/app/__init__.py';
    await roundTrip([{ type: 'paragraph', content: [text('See '), { type: 'link', href: url, content: [text(url)] }] }]);
  });

  test('17. a pasted link whose text is an address holding "&amp;"', async () => {
    // Same raw label: inside a label "&amp;" is a character reference again and comes back as "&".
    const url = 'https://example.com/search?q=a&amp;page=2';
    await roundTrip([{ type: 'paragraph', content: [{ type: 'link', href: url, content: [text(url)] }] }]);
  });

  test('18. an address ending in "&amp;"', async () => {
    // BARE_URL stops before ";" and leaves "&amp" raw. GFM drops a trailing entity-like "&amp;" from the link,
    // and outside it "&amp;" decodes to "&": text loses "amp;".
    await roundTrip([para('Feed: https://example.com/rss?a=1&amp;')]);
  });
});

describe('tables', () => {
  const table = (rows: unknown[][][]): ExportBlock => ({
    type: 'table',
    content: {
      type: 'tableContent',
      rows: rows.map((cells) => ({ cells: cells.map((content) => ({ type: 'tableCell', content, props: { textAlignment: 'left' } })) })),
    },
  });

  test('19. inline code holding a backslash before a pipe (a grep pattern) in a cell', async () => {
    // pipes() turns "a\|b" into "`a\\|b`". micromark's table reads "\\" as an escaped backslash and the "|" as a
    // cell divider (its documented difference from GitHub), so the cell splits and the code span is broken.
    // No way of writing it reads back as code, so it is written as text and the code counted as lost.
    const { losses } = await roundTrip([table([[[text('Pattern')]], [[text("grep 'a\\|b'", CODE)]]])]);
    expect(losses).toEqual({ formatting: 1, headerlessTable: 1 });
  });

  test('20. an address with a pipe in a cell', async () => {
    // bare() percent-encodes the pipe, so the text comes back as "%7C". Not counted anywhere.
    await roundTrip([table([[[text('Fonts')]], [[text('https://fonts.googleapis.com/css?family=Roboto|Lato')]]])]);
  });
});

describe('blocks', () => {
  test('21. an empty to-do in the middle of a checklist', async () => {
    // Written "- [ ] " with nothing after. GFM's task check needs a non-space after "] " before the end of the
    // paragraph, so this is a bullet item whose text is "[ ]".
    const item = (value: string): ExportBlock => ({ type: 'checkListItem', props: { checked: false }, content: value ? [text(value)] : [] });
    await roundTrip([item('Milk'), item(''), item('Eggs')]);
  });

  test('22. a page that opens with a rule, a "Key: value" line and a rule', async () => {
    // "---\n\nStatus: draft\n\n---" matches FRONT_MATTER in markdownToBlocks, so three blocks become one YAML
    // code block.
    await roundTrip([{ type: 'divider' }, para('Status: draft'), { type: 'divider' }, para('Body text')]);
  });

  test('23. a quote with a paragraph nested in it', async () => {
    // Written "> Said once\n>\n> Nested". Import joins a quote's leading paragraphs into its text, so two blocks
    // become one. (The stored form fences this case for that reason; the readable form does not.)
    const { losses } = await roundTrip([{ type: 'quote', content: [text('Said once')], children: [para('Nested under the quote')] }]);
    expect(losses).toEqual({ indents: 1 });
  });

  test('24. a paragraph indented under another with Tab', async () => {
    // flat() writes the child after its parent at the same level, uncounted: the nesting is lost.
    const { losses } = await roundTrip([{ type: 'paragraph', content: [text('Parent')], children: [para('Indented child')] }]);
    expect(losses).toEqual({ indents: 1 });
  });

  test('25. an empty bullet with a paragraph under it', async () => {
    // "- \n\n  Child": a list item may start with at most one blank line, so the item ends empty and the child
    // becomes a paragraph after the list.
    await roundTrip([{ type: 'bulletListItem', content: [], children: [para('Child paragraph')] }]);
  });

  test('26. a paragraph holding only a line break (Shift+Enter on an empty line)', async () => {
    // breaks() drops trailing breaks, the body is empty, and render() skips a block with no lines: the block
    // vanishes and its gap with it. Not counted.
    await roundTrip([para('Before'), para('\n'), para('After')]);
  });

  test('27. a paragraph that starts with inline code "``", then a code block with two blank lines', async () => {
    // The paragraph's line starts "``` `` ```". tidy() takes it for a fence opening, the code block's own "```"
    // then closes it, and tidy() collapses the code's two blank lines into one: the code changes.
    await roundTrip([
      { type: 'paragraph', content: [text('``', CODE), text(' marks an empty code span')] },
      { type: 'codeBlock', props: { language: 'text' }, content: [text('def a():\n    pass\n\n\ndef b():\n    pass')] },
    ]);
  });

  test('28. bold after punctuation outside the Basic Multilingual Plane', async () => {
    // beside() reads U+1E95E (Adlam initial exclamation, Po) as punctuation, so "**" may open between it and '"'.
    // micromark classifies UTF-16 code units, sees a lone surrogate ("other"), and will not open: "**" stays text.
    await roundTrip([para('\u{1E95E}', ['"x"', B])]);
  });

  test('29. a link to a network share ending in a backslash', async () => {
    // destination() writes the address raw: "(\\fileserver\share\)". The last "\)" escapes the closing bracket,
    // so there is no link and the brackets and address show as text.
    await roundTrip([
      { type: 'paragraph', content: [text('See '), { type: 'link', href: '\\\\fileserver\\share\\', content: [text('Team share')] }] },
    ]);
  });

  test('30. an image with a paragraph indented under it', async () => {
    // media() wrote the image alone, so the paragraph under it was left out and nothing said so.
    const { losses } = await roundTrip([
      { type: 'image', props: { url: 'https://example.com/a.png', name: 'a.png' }, children: [para('Under the image')] },
    ]);
    expect(losses).toEqual({ indents: 1 });
  });

  test('31. a quote whose first block under it is an image', async () => {
    // Markdown writes an image as a paragraph, so it would join the quote's text like 23.
    const { losses } = await roundTrip([
      { type: 'quote', content: [text('Said once')], children: [{ type: 'image', props: { url: 'https://example.com/a.png' } }] },
    ]);
    expect(losses).toEqual({ indents: 1 });
  });

  test('a quote with a list under it keeps the list inside, with nothing counted', async () => {
    const { losses } = await roundTrip([
      { type: 'quote', content: [text('Said once')], children: [{ type: 'bulletListItem', content: [text('a point')] }] },
    ]);
    expect(losses).toEqual({});
  });
});

describe('the addresses read as links where Markdown can say so', () => {
  test('an address with a scheme is written <...>, so other apps link it too', async () => {
    const { markdown } = await readableMarkdown([para('Docs: https://example.com/a_b.')], { origin: ORIGIN });
    expect(markdown).toBe('Docs: <https://example.com/a_b>.\n');
    expect(markdownToBlocks(markdown)[0].content).toContainEqual(
      expect.objectContaining({ type: 'link', href: 'https://example.com/a_b' }),
    );
  });

  test('a www address and an address inside a link\'s text are escaped, so the parser keeps every character of them', async () => {
    const url = 'https://example.com/a';
    const { markdown } = await readableMarkdown(
      [para('www.example.com'), { type: 'paragraph', content: [{ type: 'link', href: url, content: [text(url)] }] }],
      { origin: ORIGIN },
    );
    expect(markdown).toBe('www\\.example.com\n\n[https\\://example.com/a](https://example.com/a)\n');
  });
});

describe('a second reviewer: lists, where a list inside an item follows its text with no blank line', () => {
  test('b1. an empty bullet indented under another (Enter, then Tab, then left)', async () => {
    // Written "- Packing list\n  - ". An empty item cannot interrupt a paragraph, so "  - " is read as a setext
    // underline: the parent's text becomes an h2 inside the item and the empty bullet is gone.
    await roundTrip([bullet('Packing list', [bullet('')]), bullet('Tickets')]);
  });

  test('b2. an empty numbered item indented under a bullet', async () => {
    // Written "- Agenda\n  1. ". The empty item cannot interrupt the paragraph either, so "1." is read as the
    // paragraph's second line: the bullet's text becomes "Agenda\n1." and the numbered item is gone.
    await roundTrip([bullet('Agenda', [numbered('')])]);
  });

  test('b3. a numbered list under a bullet that starts past 1', async () => {
    // Written "- Steps left\n  3. Deploy\n  4. Announce". Only a list starting at 1 may interrupt a paragraph, so
    // both lines join the bullet's text and the nested list is gone.
    await roundTrip([bullet('Steps left', [numbered('Deploy', { start: 3 }), numbered('Announce')])]);
  });
});

describe('a second reviewer: blocks the export left out without counting them', () => {
  test('b4. an image or file placeholder never given a file (/image or /file, then nothing)', async () => {
    // media() returns no lines for an empty url, and render() skips a block with no lines: both blocks vanish,
    // and "files" or "images" is never counted (lose() comes after the early return).
    // Now each is named and counted, as an image or file that could not be put in is.
    const { markdown, losses } = await readableMarkdown(
      [
        para('Photos from the offsite:'),
        { type: 'image', props: { url: '', caption: '', name: '' } },
        { type: 'file', props: { url: '', name: '' } },
        para('More to follow'),
      ],
      { origin: ORIGIN },
    );
    expect(losses).toEqual({ images: 1, files: 1 });
    expect(markdown).toBe('Photos from the offsite:\n\n*Image not included: an image*\n\n*File not included: a file*\n\nMore to follow\n');
  });

  test('b5. an empty paragraph under a bullet (Enter, Tab, then Backspace turns the item into a paragraph)', async () => {
    // render() drops the empty paragraphs at the end of every list of blocks, nested ones too, as the editor's
    // room to type. Written "- Ideas": the child is gone, not a no-break space.
    await roundTrip([bullet('Ideas', [empty()]), bullet('Plans')]);
  });

  test('b6. a paragraph indented under a divider with Tab', async () => {
    // one() returns ['---'] for a divider and never looks at its children, so the paragraph is dropped and no
    // indent is counted. Written "Part one\n\n---\n\nPart two".
    const { losses } = await roundTrip([para('Part one'), { type: 'divider', children: [para('Indented by accident')] }, para('Part two')]);
    expect(losses).toEqual({ indents: 1 });
  });
});

describe('a second reviewer: text the export changed', () => {
  test('b7. a table cell with a trailing space, not in the last column', async () => {
    // cell() trims every cell, so "Total " is written "| Total | 12 |" and comes back "Total". The helper trims only
    // the end of the whole table's text, so the space in the middle counts.
    const cell = (value: string) => ({ type: 'tableCell', content: [text(value)], props: { textAlignment: 'left' } });
    await roundTrip([
      {
        type: 'table',
        content: { type: 'tableContent', rows: [{ cells: [cell('Item'), cell('Cost')] }, { cells: [cell('Total '), cell('12')] }] },
      },
    ]);
  });

  test('b8. a code block whose language is atlas-block (a page that documents the stored form)', async () => {
    // Written "```atlas-block\n{...}\n```". Import reads that fence as a stored block, so the code block comes back
    // as the paragraph its JSON describes (and text that is not JSON makes Import throw).
    const json = '{\n  "type": "paragraph",\n  "content": [{ "type": "text", "text": "Hello", "styles": {} }]\n}';
    // Now the code keeps its text and loses the language, which is counted.
    const { losses } = await roundTrip([para('The stored form of one paragraph:'), { type: 'codeBlock', props: { language: 'atlas-block' }, content: [text(json)] }]);
    expect(losses).toEqual({ formatting: 1 });
  });
});
