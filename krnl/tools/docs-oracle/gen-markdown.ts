// Runs today's Markdown converters (hub/convex/lib/blocknote.ts) over a corpus and writes what
// they give, for krnl-docs to match:
//   ./node_modules/.bin/tsx gen-markdown.ts SPEC_JSON GFM_SPEC_TXT > ../../crates/krnl-docs/tests/fixtures/markdown.json
// SPEC_JSON is https://spec.commonmark.org/0.31.2/spec.json and GFM_SPEC_TXT is
// https://raw.githubusercontent.com/github/cmark-gfm/master/test/spec.txt; their examples are
// copied into the fixture, so the test needs neither.
//
// `parse` is markdownToBlocks, and then the page it makes: ids added in order, blocksNode, and
// documentMarkdown. `print` is documentMarkdown of hand-written pages, whose blocks reach
// blocksToMarkdown as documentBlocks gives them (the JSON text keeps their key order).
import { readFileSync } from 'node:fs';
import { blocksNode, documentBlocks, documentMarkdown } from '../../../hub/convex/lib/document';
import { markdownToBlocks } from '../../../hub/convex/lib/blocknote';

const [specPath, gfmPath] = process.argv.slice(2);
if (!specPath || !gfmPath) throw new Error('usage: gen-markdown.ts SPEC_JSON GFM_SPEC_TXT');

const errorMessage = (e: any) => e?.data?.message ?? String(e?.message ?? e);

/** Ids in order, as gen-fixtures.ts adds them, counted from 1 in each page. */
const withIds = (blocks: any[], next = { n: 0 }): any[] =>
  blocks.map((b) => ({ ...b, id: b.id ?? `md-${++next.n}`, children: withIds(b.children ?? [], next) }));

const sources: { source: string; markdown: string }[] = [];

for (const ex of JSON.parse(readFileSync(specPath, 'utf8')) as { example: number; markdown: string }[])
  sources.push({ source: `commonmark ${ex.example}`, markdown: ex.markdown });

// The GFM spec's extension examples: "```````` example table" ... "." ... "````````", with tabs
// written as →.
{
  const fence = '`'.repeat(32);
  const lines = readFileSync(gfmPath, 'utf8').split('\n');
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(new RegExp(`^${fence} example( \\w+)?$`));
    if (!m) continue;
    n++;
    const md: string[] = [];
    for (i++; lines[i] !== '.'; i++) md.push(lines[i]);
    while (lines[i] !== fence) i++;
    if (m[1]) sources.push({ source: `gfm ${n}${m[1]}`, markdown: md.map((l) => l + '\n').join('').replace(/→/g, '\t') });
  }
}

const own: Record<string, string> = {
  'front matter': '---\ntitle: Notes\ntags:\n  - a\n---\n# Heading\n',
  'front matter crlf': '---\r\ntitle: Notes\r\n---\r\nText\r\n',
  'front matter at the end': '---\ntitle: x\n---',
  'front matter without a key': '---\n- a\n---\nText\n',
  'front matter not at the start': '\n---\ntitle: x\n---\n',
  'front matter with unicode key': '---\nnamé: x\n---\nText\n',
  'front matter line separator': '---\ntitle: a b\n---\nText\n',
  'rule and heading': '---\nTitle\n---\n',
  'mention': 'Ask [@Rohit Kumar](mention:abcdefghij0123) today.',
  'mention spaces': '[@  Rohit  ](mention:abcdefghij0123)',
  'mention short id': '[@Rohit](mention:abc)',
  'mention upper id': '[@Rohit](mention:ABCDEFGHIJ0123)',
  'mention without at': '[Rohit](mention:abcdefghij0123)',
  'mention styled': '[**@Rohit**](mention:abcdefghij0123)',
  'mention in link text': '[see [@Rohit](mention:abcdefghij0123)](https://x.test)',
  'mention long name': `[@${'n'.repeat(250)}](mention:abcdefghij0123)`,
  'mention empty name': '[@](mention:abcdefghij0123)',
  'link with code': '[`npm run lint`](https://x.test/lint) and `code` **`bold code`**',
  'link with styles': '[**bold** _it_ ~~gone~~](https://x.test)',
  'link empty text': '[](https://x.test/empty)',
  'link with image': '[![alt](https://x.test/i.png)](https://x.test)',
  'link in link text image only': '[![](https://x.test/i.png)](https://x.test)',
  'reference links': '[one][a] [two][] [A]\n\n[a]: https://x.test/a\n[two]: https://x.test/two "Title"\n',
  'reference link undefined': '[one][nope] and [two]',
  'reference labels fold case': '[Hello World][HELLO   world]\n\n[hello world]: https://x.test/hw\n',
  'reference label later wins': '[x]\n\n[x]: https://x.test/first\n[x]: https://x.test/second\n',
  'reference image block': '![logo][l]\n\n[l]: https://x.test/l.png\n',
  'reference image undefined': '![logo][nope]',
  'reference image inline': 'See ![logo][l] here.\n\n[l]: https://x.test/l.png\n',
  'reference image empty alt': 'See ![][l] here.\n\n[l]: https://x.test/l.png\n',
  'image block': '![A cat](https://x.test/cat.png "Title")',
  'image block no alt': '![](https://x.test/cat.png)',
  'image inline': 'Look ![A cat](https://x.test/cat.png) here',
  'image inline no alt': 'Look ![](https://x.test/cat.png) here',
  'two images': '![a](https://x.test/a.png) ![b](https://x.test/b.png)',
  'nested image': '![foo ![bar](https://x.test/b.png)](https://x.test/f.png)',
  'nested image inline': 'Look ![foo ![bar](https://x.test/b.png)](https://x.test/f.png) here',
  'nested image three deep': '![a ![b ![c](https://x.test/c.png)](https://x.test/b.png)](https://x.test/a.png)',
  'nested image in a link in an image': '![a [b ![c](https://x.test/c.png)](https://x.test/b)](https://x.test/a.png)',
  'nested image empty alt': '![a ![](https://x.test/b.png) c](https://x.test/a.png)',
  'nested image styled': '![*a* ![**b** `c`](https://x.test/b.png) ~~d~~](https://x.test/a.png)',
  'nested image escapes': '![a &amp; "q" \\* ![b &lt; c](https://x.test/b.png)](https://x.test/a.png)',
  'nested image with html': '![a <b>bold</b> ![c](https://x.test/c.png)](https://x.test/a.png)',
  'nested image with an autolink': '![a <https://x.test/u> www.x.test ![c](https://x.test/c.png)](https://x.test/a.png)',
  'nested reference image': '![a ![b][l]](https://x.test/a.png)\n\n[l]: https://x.test/l.png\n',
  'nested image in a reference image': '![a ![b](https://x.test/b.png)][l]\n\n[l]: https://x.test/l.png\n',
  'nested image in a collapsed reference image': '![a ![b](https://x.test/b.png)][]\n\n[a ![b](https://x.test/b.png)]: https://x.test/l.png\n',
  'nested undefined reference image': '![a ![b][nope]](https://x.test/a.png)',
  'nested image in a link': '[![a ![b](https://x.test/b.png)](https://x.test/a.png)](https://x.test)',
  'nested image beside plain images': '![x](https://x.test/x.png) ![a ![b](https://x.test/b.png)](https://x.test/a.png) ![y](https://x.test/y.png)',
  'nested image over two lines': '![a\n![b](https://x.test/b.png)](https://x.test/a.png)',
  'nested image over two lines crlf': '![a\r\n![b](https://x.test/b.png)](https://x.test/a.png)\r\n',
  'nested image in a quote over two lines': '> ![a\n> ![b](https://x.test/b.png)](https://x.test/a.png)',
  'nested image in a list': '- ![a ![b](https://x.test/b.png)](https://x.test/a.png)\n- ![c](https://x.test/c.png)',
  'nested image in a table': '| a | b |\n| - | - |\n| ![b ![c](https://x.test/c.png)](https://x.test/b.png) | ![d](https://x.test/d.png) |\n',
  'nested image in a heading': '# ![a ![b](https://x.test/b.png)](https://x.test/a.png)',
  'nested image in a footnote': 'Text[^1] and ![p ![q](https://x.test/q.png)](https://x.test/p.png)\n\n[^1]: ![n ![m](https://x.test/m.png)](https://x.test/n.png)\n',
  'nested image in footnotes called out of order': 'B[^b] A[^a]\n\n[^a]: ![a ![b](https://x.test/b.png)](https://x.test/a.png)\n[^b]: ![c ![d](https://x.test/d.png)](https://x.test/c.png)\n[^c]: ![e ![f](https://x.test/f.png)](https://x.test/e.png)\n',
  'nested image with a hard break': '![a ![b](https://x.test/b.png)\\\nc](https://x.test/a.png)',
  'nested image with a trailing hard break': '![a ![b](https://x.test/b.png)  \nc](https://x.test/a.png)',
  'nested image with a hard break in the inner image': '![a ![b\\\nc](https://x.test/b.png)](https://x.test/a.png)',
  'nested image with a hard break crlf': '![a ![b](https://x.test/b.png)\\\r\nc](https://x.test/a.png)\r\nNext\r\nline\r\n',
  'nested image with a hard break cr': '![a ![b](https://x.test/b.png)\\\rc](https://x.test/a.png)\rNext\rline\r',
  'nested image after an escaped backslash with a hard break': '![a \\\\![b](https://x.test/b.png)\\\nc](https://x.test/a.png)',
  'nested image with a hard break beside another break': 'x\\\ny ![a ![b](https://x.test/b.png)\\\nc](https://x.test/a.png)',
  'nested image in a quote with a hard break': '> ![a ![b](https://x.test/b.png)\\\n> c](https://x.test/a.png)',
  'nested image after a byte order mark and a script': '\uFEFF<script>\n![decoy](https://x.test/d.png)\n```\n</script>\n\n![real ![inner](https://x.test/i.png)](https://x.test/r.png)\n\n[^x]: ![n ![m](https://x.test/m.png)](https://x.test/n.png)\n',
  'nested image in a footnote beside a label with a caret': 'T[^ok] U[^x^y]\n\n[^ok]: ![A ![B](https://x.test/b.png)](https://x.test/a.png)\n[^x^y]: note\n',
  'nested image beside a footnote without one': 'T[^a] ![p ![q](https://x.test/q.png)](https://x.test/p.png)\n\n[^a]: ![n](https://x.test/n.png)\n',
  'nested image beside a reference image': '![r][l] ![a ![b](https://x.test/b.png)](https://x.test/a.png)\n\n[l]: https://x.test/l.png\n[l]: https://x.test/other.png\n',
  'nested image beside an image with an unsafe address': '![j](javascript:alert(1)) ![a ![b](https://x.test/b.png)](https://x.test/a.png)',
  'image with code over two lines and an image in its title': '![a `x\ny`](https://x.test/a.png "![")',
  'image with code over two lines and an image in its address': '![a `x\ny`](https://x.test/![.png)',
  'nested image in footnotes whose labels have backticks': '[^a%60b]\n\n[^a`b]\n\n[^d`e]\n\n[^a`b]: ![A ![one](https://x.test/i.png)](https://x.test/same.png)\n[^a%60b]: ![B ![two](https://x.test/i.png)](https://x.test/same.png)\n[^d`e]: note\n',
  'nested referenced image beside an extra table cell': '| a |\n| - |\n| ![A ![one][inner]][outer] | ![extra](/extra.png) |\n\n[inner]: /inner.png\n[outer]: /outer.png\n',
  'nested image with an address from a character reference': '![a ![b](https://x.test/b.png)](https://x.test/&#33;[.png)',
  'nested empty image beside html over two lines': '![a ![](https://x.test/`) <tag a="`  \nx"> c](https://x.test/a.png)',
  'image with code over two lines holding an image opener': '![a `![b]\ny`](https://x.test/a.png)',
  'image with an image in its title': '![a](https://x.test/a.png "![b](https://x.test/b.png)")',
  'image with an escaped image in its label': '![a \\![b](https://x.test/b.png)](https://x.test/a.png)',
  'footnotes': 'Text with a note.[^1] And another.[^Note]\n\n[^1]: The note.\n[^Note]: Second, *styled*.\n',
  'footnote with list': 'A[^x]\n\n[^x]:\n    - one\n    - two\n',
  'footnote empty': 'A[^e]\n\n[^e]:\n',
  'footnote code first': 'A[^c]\n\n[^c]:\n        code\n',
  'footnote undefined': 'A[^missing] b',
  'atlas block': '```atlas-block\n{"type":"toggleListItem","content":[{"type":"text","text":"Hi","styles":{}}]}\n```',
  'atlas block with id': '```atlas-block\n{"id":"keep","type":"image","props":{"url":"https://x.test/a.png"}}\n```',
  'atlas block bad json': '```atlas-block\n{"type":\n```',
  'atlas block array': '```atlas-block\n[1, 2]\n```',
  'atlas block null': '```atlas-block\nnull\n```',
  'atlas block string': '```atlas-block\n"text"\n```',
  'atlas block no type': '```atlas-block\n{"props":{}}\n```',
  'atlas block number type': '```atlas-block\n{"type":3}\n```',
  'atlas block keys repeated': '```atlas-block\n{"type":"paragraph","type":"heading","props":{"level":2}}\n```',
  'database view': [
    '```atlas-database-view',
    'Tasks · Board',
    '/w/x/databases/y',
    '{',
    '  "id": "dv",',
    '  "type": "databaseView",',
    '  "props": { "databaseId": "d1", "viewId": "v1" }',
    '}',
    '```',
  ].join('\n'),
  'database view wrong type': '```atlas-database-view\na\nb\n{"type":"paragraph"}\n```',
  'database view bad json': '```atlas-database-view\na\nb\n{\n```',
  'database view null': '```atlas-database-view\na\nb\nnull\n```',
  'code languages': '```js title="x"\nlet a;\n```\n\n```\nplain\n```\n\n~~~ py \nx\n~~~\n\n    indented\n',
  'lists': '- a\n- b\n\n  more b\n- c\n  1. one\n  2. two\n\n3. three\n4. four\n\n0. zero\n\n1. one\n',
  'list starts': '5. five\n6. six\n\n- x\n\n1) paren\n\n007. big\n',
  'task lists': '- [ ] open\n- [x] done\n- [X] upper\n- [ ]\n- plain\n\n1. [x] numbered done\n',
  'task list nested': '- [ ] parent\n  - [x] child\n  - plain child\n',
  'list item starting with code': '- ```\n  code\n  ```\n  after\n',
  'list item starting with heading': '- # heading\n  text\n',
  'empty list items': '-\n-\n- a\n',
  'quotes': '> one\n> two\n>\n> three\n\n> - a\n> - b\n\n> text\n> - list\n> more\n\n> > nested\n',
  'quote then code': '> lead\n>\n> ```\n> code\n> ```\n>\n> after\n',
  'quote empty': '>\n',
  'headings': '# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six\n####### Seven\n\nSetext\n===\n\nTwo\n---\n',
  'heading styled': '# **Bold** _and_ `code` [link](https://x.test)\n',
  'empty heading': '#\n',
  'breaks': 'line one  \nline two\\\nline three\nsoft\n',
  'html': '<div>\nblock html\n</div>\n\ninline <b>bold</b> html\n\n<!-- comment -->\n',
  'entities': '&amp; &copy; &#35; &#x41; &nbsp; &bogus; &ouml;',
  'escapes': '\\* \\_ \\` \\\\ \\# \\[ \\] \\! \\< \\> \\| \\~ \\& \\a',
  'autolinks': '<https://x.test/a> <mailto:a@b.test> <a@b.test>',
  'literal autolinks': 'www.x.test/a, https://x.test/b. a@b.test (www.x.test/c) http://x.test/a_b_',
  'literal autolinks trailing': 'Visit www.x.test/path?q=1&a=2). and https://x.test/(x) and https://x.test/a)b',
  'literal autolink in code': '`https://x.test` and [https://x.test](https://y.test)',
  'strike single tilde': '~one~ ~~two~~ ~~~three~~~',
  'styles nested': '***both*** **_both_** _**both**_ **bold *italic* bold** ~~**x**~~',
  'intraword': 'snake_case_word and 2*3*4 and a**b**c',
  'tables': '| Left | Centre | Right | None |\n|:-----|:------:|------:|------|\n| a | **b** | `c` | [d](https://x.test) |\n| e \\| f | | g |\n| 1 | 2 | 3 | 4 | 5 |\n',
  'table no body': '| a | b |\n| - | - |\n',
  'table escaped pipe in code': '| a |\n| - |\n| `x \\| y` |\n',
  'table with image': '| a |\n| - |\n| ![i](https://x.test/i.png) |\n',
  'thematic breaks': '***\n\n- - -\n\n___\n',
  'definition only': '[a]: https://x.test\n',
  'blank': '',
  'spaces only': '   \n\n  \n',
  'unicode': 'Emoji 👋🏽, 日本語, नमस्ते, and RTL שלום.\n',
  'nul and bom': '﻿Text with \u0000 nul.\n',
  'crlf': 'one\r\ntwo\r\n\r\n- a\r\n- b\r\n',
  'cr only': 'one\rtwo\r\rthree',
  'tabs': '\tcode\n-\ttab list\n\n>\tquote\n',
  'line separator': 'a b c',
  'lone surrogate free': 'a 𝒜 b',
  'deep quote': '>'.repeat(40) + ' deep',
  'deep list': Array.from({ length: 30 }, (_, i) => '  '.repeat(i) + '- level ' + i).join('\n'),
  'deep emphasis': '*'.repeat(30) + 'x' + '*'.repeat(30),
  'unclosed fence': '```js\nno end',
  'link destinations': '[a](<url with spaces>) [b](url(paren)) [c](</x>) [d](https://x.test "t") [e]()',
  'link with angle text': '[<b>x</b>](https://x.test)',
  'mention link reference': '[@Rohit][m]\n\n[m]: mention:abcdefghij0123\n',
  'bare mention autolink': '<mention:abcdefghij0123>',
};
for (const [name, markdown] of Object.entries(own)) sources.push({ source: `own: ${name}`, markdown });

const parse = sources.map(({ source, markdown }) => {
  let blocks: any[];
  try {
    blocks = markdownToBlocks(markdown);
  } catch (e) {
    return { source, markdown, error: errorMessage(e) };
  }
  // JSON drops what is undefined (a list item's absent props), as the API does.
  const out: Record<string, unknown> = { source, markdown, blocks: JSON.parse(JSON.stringify(blocks)) };
  try {
    out.markdownOut = documentMarkdown(blocksNode(withIds(blocks)));
  } catch (e) {
    out.docError = errorMessage(e);
  }
  return out;
});

// ---------------------------------------------------------------- blocks -> markdown

const t = (text: string, styles: Record<string, unknown> = {}) => ({ type: 'text', text, styles });
const b = (type: string, content?: unknown, props?: Record<string, unknown>, children?: unknown[]) => ({
  type,
  ...(props ? { props } : {}),
  ...(content !== undefined ? { content } : {}),
  ...(children ? { children } : {}),
});
const p = (content: unknown, children?: unknown[]) => b('paragraph', content, undefined, children);
const link = (href: string, content: unknown[]) => ({ type: 'link', href, content });
const mention = (memberId: string, name: string) => ({ type: 'mention', props: { memberId, name } });
const table = (rows: unknown[][], extra: Record<string, unknown> = {}, props?: Record<string, unknown>) =>
  b('table', { type: 'tableContent', rows: rows.map((cells) => ({ cells })), ...extra }, props);
const cell = (content: unknown[], props: Record<string, unknown> = {}) => ({ type: 'tableCell', content, props });

const pages: Record<string, unknown[]> = {
  'escapes': [p('Stars * under _ ticks ` back \\ tilde ~ [brackets] # hash ! bang <tag> pipe |')],
  'entity text': [p('&amp; &#35; &#x41; &copy; & alone &; &a b;')],
  'line starts': [p('1. not a list\n2) nor this\n- nor this\n+ nor this\n---\n===\n-- two\n1.no space')],
  'line start in text': [p('a\n10. ten\n-x')],
  'bare urls': [
    p('See https://x.test/a_b*c and www.x.test/~x_ then http://x.test/a] and https://x.test/a\\b'),
  ],
  'bare url then entity character': [
    p('https://x.test/a| www.x.test/b_ https://x.test/c* https://x.test/d< https://x.test/e[ https://x.test/f#'),
  ],
  'bare url after a word': [p('xhttps://x.test/a_b and éhttps://x.test/c_d and _https://x.test/e_f')],
  'bare url trailing punctuation': [p('https://x.test/a. https://x.test/b, https://x.test/c) https://x.test/d_')],
  'bare url with unicode space': [p('https://x.test/a b_c https://x.test/d　e_f')],
  'code spans': [
    p([
      t('a`b', { code: true }),
      t(' '),
      t('`start', { code: true }),
      t(' '),
      t('end`', { code: true }),
      t(' '),
      t(' padded ', { code: true }),
      t(' '),
      t('   ', { code: true }),
      t(' '),
      t('``double``', { code: true }),
      t(' '),
      t(' ', { code: true }),
    ]),
  ],
  'styles': [
    p([
      t('bold', { bold: true }),
      t(' '),
      t('italic', { italic: true }),
      t(' '),
      t('struck', { strike: true }),
      t(' '),
      t('all', { bold: true, italic: true, strike: true }),
      t(' '),
      t('code', { code: true }),
    ]),
  ],
  'styles with spaces fence': [p([t(' bold ', { bold: true })])],
  'styles spaces only': [p([t('a'), t('   ', { bold: true }), t('b')])],
  'underline fences': [p([t('under', { underline: true })])],
  'colour fences': [p([t('red', { textColor: 'red' })])],
  'code with newline fences': [p([t('a\nb', { code: true })])],
  'newlines': [p('one\ntwo\n  indented\n\ttabbed\n')],
  'leading spaces': [p('   three spaces'), p('\tTab start')],
  'links': [
    p([
      link('https://x.test/a', [t('plain')]),
      t(' '),
      link('https://x.test/with space', [t('spaced')]),
      t(' '),
      link('https://x.test/(paren)', [t('paren', { bold: true })]),
    ]),
  ],
  'link with angle fences': [p([link('https://x.test/<a>', [t('x')])])],
  'mentions': [p([t('Ask '), mention('abcdefghij0123', 'Rohit [K] *x*'), t('.')])],
  'mention newline fences': [p([mention('abcdefghij0123', 'Ro\nhit')])],
  'headings': [1, 2, 3, 4, 5, 6].map((level) => b('heading', `Level ${level}`, { level })),
  'heading toggleable fences': [b('heading', 'Toggle', { level: 2, isToggleable: true })],
  'heading with children fences': [b('heading', 'H', { level: 1 }, [p('child')])],
  'colours fence': [b('paragraph', 'red', { textColor: 'red' }), b('paragraph', 'bg', { backgroundColor: 'blue' })],
  'alignment fences': [b('paragraph', 'centre', { textAlignment: 'center' })],
  'lists': [
    b('bulletListItem', 'one'),
    b('bulletListItem', 'two', undefined, [b('bulletListItem', 'nested'), b('numberedListItem', 'n1')]),
    b('numberedListItem', 'first'),
    b('numberedListItem', 'second', undefined, [b('checkListItem', 'deep', { checked: true })]),
    b('checkListItem', 'open', { checked: false }),
    b('checkListItem', 'done', { checked: true }),
    p('after'),
  ],
  'numbered starts': [
    b('numberedListItem', 'nine', { start: 9 }),
    b('numberedListItem', 'ten', undefined, [b('bulletListItem', 'under ten')]),
    b('numberedListItem', 'eleven'),
    p('break'),
    b('numberedListItem', 'zero', { start: 0 }),
    p('break'),
    b('numberedListItem', 'later', {}),
    b('numberedListItem', 'later start', { start: 5 }),
  ],
  'numbered wide': Array.from({ length: 12 }, (_, i) =>
    b('numberedListItem', `item ${i + 1}`, undefined, i === 10 ? [b('bulletListItem', 'child')] : undefined),
  ),
  'list with paragraph child fences': [b('bulletListItem', 'item', undefined, [p('para')])],
  'paragraph with children fences': [p('parent', [p('child')])],
  'toggle list fences': [b('toggleListItem', 'toggle', undefined, [p('inside')])],
  'quotes': [
    b('quote', 'one line'),
    b('quote', 'two\nlines'),
    b('quote', 'with list', undefined, [b('bulletListItem', 'a'), b('bulletListItem', 'b')]),
    b('quote', 'with code', undefined, [b('codeBlock', 'x = 1', { language: 'python' })]),
    b('quote', 'with quote', undefined, [b('quote', 'inner')]),
  ],
  'quote with paragraph fences': [b('quote', 'q', undefined, [p('para')])],
  'quote with table fences': [b('quote', 'q', undefined, [table([[[t('a')]], [[t('1')]]], { headerRows: 1 })])],
  'code blocks': [
    b('codeBlock', 'let a = 1;', { language: 'javascript' }),
    b('codeBlock', 'plain', { language: 'text' }),
    b('codeBlock', 'has ``` fence\nand ````', { language: 'markdown' }),
    b('codeBlock', '', { language: 'rust' }),
  ],
  'code language with space fences': [b('codeBlock', 'x', { language: 'a b' })],
  'code language atlas fences': [b('codeBlock', 'x', { language: 'atlas-block' })],
  'divider': [p('above'), b('divider'), p('below')],
  'empty paragraphs': [p('a'), p([]), p([]), p('b')],
  'only empty': [p([])],
  'media fence': [
    b('image', undefined, { url: 'https://x.test/i.png', caption: 'Cat' }),
    b('video', undefined, { url: 'https://x.test/v.mp4' }),
    b('audio', undefined, { url: 'https://x.test/a.mp3', name: 'Song' }),
    b('file', undefined, { url: 'https://x.test/f.pdf', name: 'File' }),
  ],
  'database view': [
    b('databaseView', undefined, { databaseId: 'd1', viewId: 'v1', databaseName: 'Tasks', viewName: 'Board', url: '/w/x' }),
    b('databaseView', undefined, { databaseId: 'd2', viewId: 'v2' }),
    b('databaseView', undefined, { databaseId: 'd3', viewId: 'v3', databaseName: 'Two\nlines', url: '/a\nb' }),
  ],
  'database view in list': [b('bulletListItem', 'x', undefined, [b('databaseView', undefined, { databaseId: 'd', viewId: 'v' })])],
  'simple table': [
    table(
      [
        [[t('A')], [t('B', { bold: true })], [t('C')]],
        [[t('1')], [link('https://x.test', [t('2')])], [t('3', { code: true })]],
      ],
      { headerRows: 1 },
    ),
  ],
  'aligned table': [
    table(
      [
        [cell([t('L')], { textAlignment: 'left' }), cell([t('C')], { textAlignment: 'center' }), cell([t('R')], { textAlignment: 'right' })],
        [cell([t('1')], { textAlignment: 'left' }), cell([t('2')], { textAlignment: 'center' }), cell([t('3')], { textAlignment: 'right' })],
      ],
      { headerRows: 1 },
    ),
  ],
  'table alignment differs fences': [
    table([[cell([t('a')], { textAlignment: 'center' })], [cell([t('b')], { textAlignment: 'right' })]], { headerRows: 1 }),
  ],
  'table no header fences': [table([[[t('a')]], [[t('b')]]])],
  'table two header rows fences': [table([[[t('a')]], [[t('b')]]], { headerRows: 2 })],
  'table header column fences': [table([[[t('a')]], [[t('b')]]], { headerRows: 1, headerCols: 1 })],
  'table widths fence': [table([[[t('a')]], [[t('b')]]], { headerRows: 1, columnWidths: [120] })],
  'table colour fences': [table([[[t('a')]], [[t('b')]]], { headerRows: 1 }, { textColor: 'red' })],
  'table cell colour fences': [table([[cell([t('a')], { backgroundColor: 'red' })], [[t('b')]]], { headerRows: 1 })],
  'table span fences': [table([[cell([t('a')], { colspan: 2 }), [t('x')]], [[t('b')], [t('c')]]], { headerRows: 1 })],
  'table url with pipe fences': [table([[[t('https://x.test/a|b')]], [[t('b')]]], { headerRows: 1 })],
  'table url then pipe in next text fences': [table([[[t('https://x.test/a'), t('|b')]], [[t('c')]]], { headerRows: 1 })],
  'table newline fences': [table([[[t('a\nb')]], [[t('c')]]], { headerRows: 1 })],
  'table empty cells': [table([[[t('a')], []], [[], [t('d')]]], { headerRows: 1 })],
  'table styled cell spaces': [table([[[t(' a ', { bold: true })]], [[t('b')]]], { headerRows: 1 })],
  'table mention': [table([[[mention('abcdefghij0123', 'Rohit')]], [[t('b')]]], { headerRows: 1 })],
  'table pipes in text': [table([[[t('a|b')]], [[t('c')]]], { headerRows: 1 })],
  'table with numbers': [table([[[t('1.5')]], [[t('-2')]]], { headerRows: 1 })],
  'mixed page': [
    b('heading', 'Notes', { level: 1 }),
    p([t('Some '), t('bold', { bold: true }), t(' text.')]),
    b('bulletListItem', 'a'),
    b('bulletListItem', 'b'),
    b('numberedListItem', 'c'),
    b('checkListItem', 'd', { checked: false }),
    b('quote', 'q'),
    b('divider'),
    b('codeBlock', 'x', { language: 'text' }),
  ],
  'unicode': [p('Emoji 👋🏽, 日本語, नमस्ते *ok* `tick`')],
};

let ids = 0;
const withPageIds = (blocks: any[]): any[] =>
  blocks.map((x) => ({ ...x, id: x.id ?? `p-${++ids}`, children: withPageIds(x.children ?? []) }));

const print = Object.entries(pages).map(([name, blocks]) => {
  try {
    const doc = blocksNode(withPageIds(blocks));
    return { name, blocks: JSON.stringify(documentBlocks(doc)), markdown: documentMarkdown(doc) };
  } catch (e) {
    return { name, error: errorMessage(e) };
  }
});

process.stdout.write(JSON.stringify({ parse, print }) + '\n');
