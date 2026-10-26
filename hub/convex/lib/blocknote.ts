/*
 * Markdown <-> BlockNote blocks, without a DOM.
 *
 * BlockNote's own converters go through HTML and need jsdom, which the server
 * runtime cannot load. Agents read and write docs as Markdown, so this does the
 * two directions directly: remark's syntax tree in, plain text out. It covers
 * what a doc is made of — headings, paragraphs, lists (nested, numbered,
 * checklists), quotes, code, dividers, images — plus bold, italic, strike,
 * code and links inline, and mentions as `[@Name](mention:<member id>)` links. Rich blocks use a reversible atlas-block JSON fence;
 * ordinary blocks remain readable Markdown. Stable IDs are carried by the
 * blocks API, and by fences for rich blocks, rather than cluttering plain text.
 */
import { stableSerialize } from '../../shared/databases';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { RootContent, PhrasingContent, ListItem, List } from 'mdast';

type Styles = { bold?: true; italic?: true; strike?: true; code?: true };
type Text = { type: 'text'; text: string; styles: Styles };
type Link = { type: 'link'; href: string; content: Text[] };
type Mention = { type: 'mention'; props: { memberId: string; name: string } };
type Inline = Text | Link | Mention;

/** A mention is written as a link to `mention:<member id>` whose text is the name with an @, so
 *  Markdown readers show "@Name" and a page read and written back keeps who it names (KOB-60). */
const MENTION_HREF = /^mention:([a-z0-9]{10,64})$/;
export type Block = {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?:
    | Inline[]
    | string
    | {
        type: 'tableContent';
        headerRows?: number;
        rows: { cells: (Inline[] | { type: 'tableCell'; content: Inline[]; props: { textAlignment: string } })[] }[];
      };
  children?: Block[];
};

// ------------------------------------------------------------ markdown -> blocks

/** Reference definitions (`[label]: url`) of the Markdown being read, by identifier. Set for one read. */
let definitions = new Map<string, string>();
function collectDefinitions(node: { type: string; identifier?: string; url?: string; children?: unknown[] }) {
  if (node.type === 'definition' && node.identifier !== undefined && node.url !== undefined) {
    definitions.set(node.identifier, node.url);
  }
  for (const child of node.children ?? []) collectDefinitions(child as typeof node);
}

/** A link's text, as one link. The link wins over code: the URL is information, and the code style is
 *  only looks. So a code span inside a link is plain text there (`inline` gives it no code style), and
 *  `[`npm run lint`](url)` keeps its URL. Splitting the link around the code would drop that URL. */
function linked(href: string, items: Inline[]): Link {
  const content = items.flatMap((c): Text[] =>
    c.type === 'text' ? [c] : c.type === 'mention' ? [{ type: 'text', text: `@${c.props.name}`, styles: {} }] : c.content,
  );
  return { type: 'link', href, content: content.length ? content : [{ type: 'text', text: href, styles: {} }] };
}

/** `inLink` is set for the text of a link. There the link wins: a code span keeps its other styles, without code. */
function inline(nodes: PhrasingContent[], styles: Styles = {}, inLink = false): Inline[] {
  const out: Inline[] = [];
  for (const n of nodes) {
    switch (n.type) {
      case 'linkReference': {
        // A reference link resolves to its definition; with none, it is plain text, as in CommonMark.
        const href = definitions.get(n.identifier);
        if (href === undefined) {
          out.push(...inline(n.children, styles, inLink));
          break;
        }
        out.push(linked(href, inline(n.children, styles, true)));
        break;
      }
      case 'imageReference': {
        // An image inside text keeps its address as a link: an inline image has no block of its own.
        const href = definitions.get(n.identifier);
        if (href === undefined) out.push({ type: 'text', text: n.alt ?? '', styles: { ...styles } });
        else out.push({ type: 'link', href, content: [{ type: 'text', text: n.alt || href, styles: { ...styles } }] });
        break;
      }
      case 'footnoteReference':
        out.push({ type: 'text', text: `[^${n.label ?? n.identifier}]`, styles: { ...styles } });
        break;
      case 'text':
        out.push({ type: 'text', text: n.value, styles: { ...styles } });
        break;
      case 'strong':
        out.push(...inline(n.children, { ...styles, bold: true }, inLink));
        break;
      case 'emphasis':
        out.push(...inline(n.children, { ...styles, italic: true }, inLink));
        break;
      case 'delete':
        out.push(...inline(n.children, { ...styles, strike: true }, inLink));
        break;
      case 'inlineCode':
        // Outside a link, code takes the span alone: the editor's code mark excludes bold, italic and strike.
        out.push({ type: 'text', text: n.value, styles: inLink ? { ...styles } : { code: true } });
        break;
      case 'break':
        out.push({ type: 'text', text: '\n', styles: { ...styles } });
        break;
      case 'link': {
        const content = inline(n.children, styles, true);
        const memberId = inLink ? null : MENTION_HREF.exec(n.url)?.[1];
        const text = content.map((c) => (c.type === 'text' ? c.text : '')).join('');
        if (memberId && text.startsWith('@'))
          out.push({ type: 'mention', props: { memberId, name: text.slice(1).trim().slice(0, 200) } });
        else out.push(linked(n.url, content));
        break;
      }
      case 'image':
        out.push({ type: 'link', href: n.url, content: [{ type: 'text', text: n.alt || n.url, styles: { ...styles } }] });
        break;
      default:
        if ('value' in n && typeof n.value === 'string')
          out.push({ type: 'text', text: n.value, styles: { ...styles } });
        else if ('children' in n) out.push(...inline(n.children as PhrasingContent[], styles, inLink));
    }
  }
  return out;
}

function textOf(node: RootContent): string {
  if ('value' in node && typeof node.value === 'string') return node.value;
  if ('children' in node) return (node.children as RootContent[]).map(textOf).join('');
  return '';
}

function listBlocks(list: List): Block[] {
  return list.children.map((item: ListItem, index) => {
    const type =
      typeof item.checked === 'boolean' ? 'checkListItem' : list.ordered ? 'numberedListItem' : 'bulletListItem';
    const [first, ...rest] = item.children;
    const content = first && first.type === 'paragraph' ? inline(first.children) : [];
    const children = (first && first.type !== 'paragraph' ? item.children : rest).flatMap(block);
    return {
      type,
      props:
        type === 'checkListItem'
          ? { checked: !!item.checked }
          : list.ordered && index === 0 && list.start !== null && list.start !== undefined && list.start !== 1
            ? { start: list.start }
            : undefined,
      content,
      children,
    };
  });
}

function block(node: RootContent): Block[] {
  switch (node.type) {
    case 'heading':
      return [{ type: 'heading', props: { level: node.depth }, content: inline(node.children) }];
    case 'paragraph': {
      const only = node.children.length === 1 ? node.children[0] : null;
      if (only && only.type === 'image') return [{ type: 'image', props: { url: only.url, caption: only.alt ?? '' } }];
      if (only && only.type === 'imageReference' && definitions.has(only.identifier))
        return [{ type: 'image', props: { url: definitions.get(only.identifier)!, caption: only.alt ?? '' } }];
      return [{ type: 'paragraph', content: inline(node.children) }];
    }
    case 'list':
      return listBlocks(node);
    case 'code':
      if (node.lang === 'atlas-database-view') {
        const lines = node.value.split('\n');
        const value = JSON.parse(lines.slice(2).join('\n')) as Block;
        if (value.type !== 'databaseView') throw new Error('Invalid database view reference');
        return [value];
      }
      if (node.lang === 'atlas-block') {
        let value: Block;
        try {
          value = JSON.parse(node.value) as Block;
        } catch {
          throw new Error('Invalid atlas-block JSON');
        }
        if (!value || Array.isArray(value) || typeof value.type !== 'string') throw new Error('Invalid atlas-block');
        return [value];
      }
      return [{ type: 'codeBlock', props: { language: node.lang ?? 'text' }, content: node.value }];
    case 'blockquote': {
      // The quote's leading paragraphs are its text, one line each. Lists, code, nested quotes and
      // anything after them keep their own structure as blocks inside the quote.
      const lead = node.children.findIndex((c) => c.type !== 'paragraph');
      const paragraphs = lead < 0 ? node.children : node.children.slice(0, lead);
      const rest = lead < 0 ? [] : node.children.slice(lead);
      return [
        {
          type: 'quote',
          content: paragraphs.flatMap((c, i) => [
            ...(i ? [{ type: 'text' as const, text: '\n', styles: {} }] : []),
            ...(c.type === 'paragraph' ? inline(c.children) : []),
          ]),
          ...(rest.length ? { children: rest.flatMap(block) } : {}),
        },
      ];
    }
    case 'footnoteDefinition': {
      // A footnote stays where it was written, labelled as it was.
      const [first, ...rest] = node.children.flatMap(block);
      const label: Inline = { type: 'text', text: `[^${node.label ?? node.identifier}]: `, styles: {} };
      if (first?.type === 'paragraph' && Array.isArray(first.content))
        return [{ ...first, content: [label, ...(first.content)] }, ...rest];
      return [{ type: 'paragraph', content: [label] }, ...(first ? [first] : []), ...rest];
    }
    case 'thematicBreak':
      return [{ type: 'divider' }];
    case 'table':
      return [
        {
          type: 'table',
          content: {
            type: 'tableContent',
            headerRows: 1,
            rows: node.children.map((row) => ({
              cells: row.children.map((cell, i) =>
                node.align?.[i]
                  ? {
                      type: 'tableCell' as const,
                      content: inline(cell.children),
                      props: { textAlignment: node.align[i] },
                    }
                  : inline(cell.children),
              ),
            })),
          },
        },
      ];
    default: {
      const text = textOf(node);
      return text ? [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }] : [];
    }
  }
}

/** YAML front matter at the very start, which Markdown alone would read as a rule and a heading. */
const FRONT_MATTER = /^---[ \t]*\r?\n((?:[\w-]+:.*|[ \t-].*|[ \t]*)(?:\r?\n(?:[\w-]+:.*|[ \t-].*|[ \t]*))*)\r?\n---[ \t]*(?:\r?\n|$)/;

export function markdownToBlocks(markdown: string): Block[] {
  // Front matter is kept as a YAML code block rather than read as a divider and a heading.
  const front = FRONT_MATTER.exec(markdown);
  const header: Block[] =
    front && /^[\w-]+:/m.test(front[1])
      ? [{ type: 'codeBlock', props: { language: 'yaml' }, content: front[1] }]
      : [];
  if (header.length) markdown = markdown.slice(front![0].length);
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  definitions = new Map();
  try {
    collectDefinitions(tree);
    const blocks = [...header, ...tree.children.flatMap(block)];
    return blocks.length ? blocks : [{ type: 'paragraph', content: [] }];
  } finally {
    definitions = new Map();
  }
}

// ------------------------------------------------------------ blocks -> markdown

type AnyInline = {
  type: string;
  text?: string;
  styles?: Record<string, unknown>;
  href?: string;
  props?: { memberId?: unknown; name?: unknown };
  content?: AnyInline[];
};
type AnyBlock = {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: AnyBlock[];
};

/** Web addresses are left as typed: GFM links them as they are, so escapes would become part of them. */
const BARE_URL = /\b(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,:;"')\]*_~?!]/g;

/** Named references for the characters `escapeText` escapes. Right after an address a backslash
 *  would join the link, while GFM ends a link before an entity. */
const ENTITY: Record<string, string> = {
  '\\': '&bsol;', '`': '&grave;', '*': '&ast;', _: '&lowbar;', '~': '&tilde;', '[': '&lsqb;', ']': '&rsqb;',
  '#': '&num;', '!': '&excl;', '<': '&lt;', '>': '&gt;', '|': '&vert;',
};

function escape(text: string) {
  let out = '';
  let at = 0;
  for (const match of text.matchAll(BARE_URL)) {
    out += escapeText(text.slice(at, match.index)) + match[0];
    at = match.index + match[0].length;
    const next = text[at];
    if (next && ENTITY[next]) {
      out += ENTITY[next];
      at++;
    }
  }
  return out + escapeText(text.slice(at));
}

function escapeText(text: string) {
  return text
    .replace(/([\\`*_~[\]#!<>|])/g, '\\$1')
    // An entity typed as text stays text: "&amp;" must not come back as "&".
    .replace(/&(?=#?\w+;)/g, '\\&')
    .replace(/(^|\n)(\d+)([.)])(?=\s)/g, '$1$2\\$3')
    .replace(/(^|\n)([-+])(?=\s)/g, '$1\\$2')
    .replace(/(^|\n)([=-]{3,})(?=\n|$)/g, '$1\\$2');
}

function codeInline(text: string) {
  const fence = '`'.repeat(Math.max(1, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length + 1)));
  const padding = text.startsWith('`') || text.endsWith('`') || (/^ .+ $/.test(text) && text.trim()) ? ' ' : '';
  return `${fence}${padding}${text}${padding}${fence}`;
}

function inlineMd(content: unknown): string {
  if (typeof content === 'string') return escape(content);
  if (!Array.isArray(content)) return '';
  return (content as AnyInline[])
    .map((c) => {
      if (c.type === 'link') {
        const href = c.href ?? '';
        return `[${inlineMd(c.content ?? [])}](${/[\s()]/.test(href) ? `<${href}>` : href})`;
      }
      if (c.type === 'mention') return `[@${escape(propText(c.props?.name))}](mention:${propText(c.props?.memberId)})`;
      if (c.type !== 'text') return '';
      const s = c.styles ?? {};
      let t = s.code ? codeInline(c.text ?? '') : escape(c.text ?? '');
      if (!t.trim()) return t;
      const leading = s.code ? '' : (t.match(/^\s*/)?.[0] ?? '');
      const trailing = s.code ? '' : (t.match(/\s*$/)?.[0] ?? '');
      t = t.slice(leading.length, trailing.length ? -trailing.length : undefined);
      if (s.strike) t = `~~${t}~~`;
      if (s.italic) t = `*${t}*`;
      if (s.bold) t = `**${t}**`;
      return leading + t + trailing;
    })
    .join('')
    .replace(/\n/g, '  \n')
    // Markdown drops spaces at the start of a line; as character references they are kept.
    .replace(/(^| {2}\n)([ \t]+)/g, (_, start: string, space: string) =>
      start + space.replace(/ /g, '&#32;').replace(/\t/g, '&#9;'),
    );
}

const ordinaryInline = (content: unknown): boolean =>
  typeof content === 'string' ||
  (Array.isArray(content) &&
    content.every((value: AnyInline) => {
      if (value.type === 'link')
        return typeof value.href === 'string' && !/[<>\n]/.test(value.href) && ordinaryInline(value.content);
      if (value.type === 'mention')
        return (
          typeof value.props?.memberId === 'string' &&
          MENTION_HREF.test(`mention:${value.props.memberId}`) &&
          typeof value.props.name === 'string' &&
          !/[\n\r]/.test(value.props.name)
        );
      return (
        value.type === 'text' &&
        typeof value.text === 'string' &&
        !(value.styles?.code && value.text.includes('\n')) &&
        !((value.styles?.bold || value.styles?.italic || value.styles?.strike) && /(^\s|\s$)/.test(value.text)) &&
        Object.entries(value.styles ?? {}).every(
          ([key, v]) => ['bold', 'italic', 'strike', 'code'].includes(key) && v === true,
        )
      );
    }));

/** A prop as Markdown text: blocks come from clients, so anything but a string or number is dropped. */
const propText = (value: unknown) => (typeof value === 'string' || typeof value === 'number' ? String(value) : '');

type TableCell = { type?: string; content?: unknown; props?: Record<string, unknown> };
const ALIGN: Record<string, string> = { left: '---', center: ':---:', right: '---:' };

/** A table GFM can carry exactly: one header row, single-line plain cells, per-column alignment. */
function simpleTable(b: AnyBlock): string[] | null {
  if (b.type !== 'table' || b.children?.length) return null;
  if (Object.entries(b.props ?? {}).some(([k, v]) => v !== undefined && !(k === 'textColor' && v === 'default')))
    return null;
  const table = b.content as { type?: string; headerRows?: number; headerCols?: number; columnWidths?: unknown[]; rows?: { cells: unknown[] }[] };
  const rows = table?.rows ?? [];
  const width = rows[0]?.cells.length ?? 0;
  if (
    table?.type !== 'tableContent' ||
    table.headerRows !== 1 ||
    table.headerCols ||
    (table.columnWidths ?? []).some((w) => w !== null && w !== undefined) ||
    !width ||
    rows.some((row) => row.cells.length !== width)
  )
    return null;
  const align: (string | undefined)[] = [];
  for (const row of rows)
    for (const [i, raw] of row.cells.entries()) {
      const cell: TableCell = Array.isArray(raw) ? { content: raw } : (raw as TableCell);
      const p = cell.props ?? {};
      const a = p.textAlignment ?? 'left';
      if (
        (cell.type !== undefined && cell.type !== 'tableCell') ||
        ![undefined, 1].includes(p.colspan as number) ||
        ![undefined, 1].includes(p.rowspan as number) ||
        ![undefined, 'default'].includes(p.backgroundColor as string) ||
        ![undefined, 'default'].includes(p.textColor as string) ||
        typeof a !== 'string' ||
        !ALIGN[a] ||
        (align[i] !== undefined && align[i] !== a) ||
        !ordinaryInline(cell.content ?? []) ||
        // A web address keeps a "|" as typed, which a table would read as a new cell.
        /(?:https?:\/\/|www\.)[^\s<>]*\|/.test(JSON.stringify(cell.content ?? [])) ||
        JSON.stringify(cell.content ?? []).includes('\\n')
      )
        return null;
      align[i] = a;
    }
  return align.map((a) => ALIGN[a!]);
}

function needsFence(b: AnyBlock): boolean {
  if (b.type === 'table') return !simpleTable(b);
  if (
    ![
      'paragraph',
      'heading',
      'bulletListItem',
      'numberedListItem',
      'checkListItem',
      'quote',
      'codeBlock',
      'divider',
    ].includes(b.type)
  )
    return true;
  const normalProps: Record<string, unknown> = {
    textColor: 'default',
    backgroundColor: 'default',
    textAlignment: 'left',
    isToggleable: false,
  };
  for (const [key, value] of Object.entries(b.props ?? {})) {
    if (value === undefined || (key in normalProps && normalProps[key] === value)) continue;
    if (key === 'level' && b.type === 'heading' && Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 6)
      continue;
    if (key === 'checked' && b.type === 'checkListItem' && typeof value === 'boolean') continue;
    if (
      key === 'language' &&
      b.type === 'codeBlock' &&
      typeof value === 'string' &&
      value !== '' &&
      value !== 'atlas-block' &&
      !/[\s`]/.test(value)
    )
      continue;
    // A list start is represented only on the first item. Other list props
    // cannot be expressed without losing the editor's exact semantics.
    if (key === 'start' && b.type === 'numberedListItem' && Number.isSafeInteger(value) && Number(value) >= 0) continue;
    return true;
  }
  if (b.content !== undefined && !ordinaryInline(b.content)) return true;
  const kids = b.children ?? [];
  // A quote can hold lists, code and other quotes, as Markdown can. A paragraph right inside it
  // would read back as part of its text, so that keeps the exact form.
  if (b.type === 'quote' && kids.length)
    return kids.some((c) => c.type === 'paragraph' || c.type === 'table' || needsFence(c));
  if (
    kids.length &&
    (!['bulletListItem', 'numberedListItem', 'checkListItem'].includes(b.type) ||
      kids.some((c) => !['bulletListItem', 'numberedListItem', 'checkListItem'].includes(c.type) || needsFence(c)))
  )
    return true;
  return false;
}

/** `indent` is the text a block's own lines start with. Children of a list item sit under its
 *  marker: two spaces for `- `, but the full width of `12. ` for a numbered item. */
function blockMd(b: AnyBlock, indent: string, ordinal: number, forceFence = false): string {
  const pad = indent;
  if (b.type === 'databaseView') {
    const p = b.props ?? {};
    const json = JSON.stringify(JSON.parse(stableSerialize(b)), null, 2);
    const fence = '`'.repeat(Math.max(3, ...Array.from(json.matchAll(/`+/g), (m) => m[0].length + 1)));
    const name = (propText(p.databaseName) || propText(p.databaseId) || 'Database').replace(/[\r\n]/g, ' ');
    const view = (propText(p.viewName) || propText(p.viewId) || 'View').replace(/[\r\n]/g, ' ');
    return `${pad}${fence}atlas-database-view\n${pad}${name} · ${view}\n${pad}${propText(p.url).replace(/[\r\n]/g, '')}\n${json.split('\n').map((line) => pad + line).join('\n')}\n${pad}${fence}`;
  }
  // atlas-block is a lossless JSON fenced extension for rich block kinds,
  // props, children and stable IDs that standard Markdown cannot represent.
  if (forceFence || needsFence(b)) {
    const json = JSON.stringify(JSON.parse(stableSerialize(b)), null, 2);
    const fence = '`'.repeat(Math.max(3, ...Array.from(json.matchAll(/`+/g), (m) => m[0].length + 1)));
    return `${pad}${fence}atlas-block\n${json
      .split('\n')
      .map((line) => pad + line)
      .join('\n')}\n${pad}${fence}`;
  }
  const childIndent = b.type === 'numberedListItem' ? indent + ' '.repeat(String(ordinal).length + 2) : indent + '  ';
  const kids = renderBlocks(b.children ?? [], childIndent).trimEnd();
  const withKids = (line: string) => (kids ? `${line}\n${kids}` : line);
  const p = b.props ?? {};
  switch (b.type) {
    case 'heading':
      return withKids(`${pad}${'#'.repeat(Number(p.level) || 1)} ${inlineMd(b.content)}`);
    case 'bulletListItem':
    case 'toggleListItem':
      return withKids(`${pad}- ${inlineMd(b.content)}`);
    case 'numberedListItem':
      return withKids(`${pad}${ordinal}. ${inlineMd(b.content)}`);
    case 'checkListItem':
      return withKids(`${pad}- [${p.checked ? 'x' : ' '}] ${inlineMd(b.content)}`);
    case 'quote': {
      const text = `${pad}> ${inlineMd(b.content).replace(/\n/g, `\n${pad}> `)}`;
      if (!b.children?.length) return text;
      const inner = renderBlocks(b.children, '').trimEnd().split('\n');
      return `${text}\n${pad}>\n${inner.map((line) => (line ? `${pad}> ${line}` : `${pad}>`)).join('\n')}`;
    }
    case 'codeBlock': {
      const text = Array.isArray(b.content)
        ? (b.content as AnyInline[]).map((c) => c.text ?? '').join('')
        : propText(b.content);
      const lang = p.language !== 'text' ? propText(p.language) : '';
      const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length + 1)));
      return withKids(`${pad}${fence}${lang}\n${text}\n${pad}${fence}`);
    }
    case 'divider':
      return `${pad}---`;
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
      return p.url ? `${pad}![${propText(p.caption ?? p.name)}](${propText(p.url)})` : '';
    case 'table': {
      const rows = ((b.content as { rows?: { cells: unknown[] }[] })?.rows ?? []).map(
        (r) =>
          '| ' + r.cells.map((cell) => inlineMd((cell as { content?: unknown })?.content ?? cell)).join(' | ') + ' |',
      );
      const align = simpleTable(b) ?? rows[0]?.split(' | ').map(() => '---') ?? [];
      if (rows.length) rows.splice(1, 0, `| ${align.join(' | ')} |`);
      return rows.map((r) => pad + r).join('\n');
    }
    default: {
      // A paragraph that merely starts like markdown syntax must stay a paragraph.
      const text = inlineMd(b.content);
      return withKids(pad + text);
    }
  }
}

function renderBlocks(blocks: AnyBlock[], indent: string): string {
  const parts: string[] = [];
  blocks.forEach((b, i) => {
    // Consecutive list items of one kind stay one list; everything else gets a blank line.
    const prev = blocks[i - 1];
    const list = (t?: string) =>
      t === 'bulletListItem' || t === 'numberedListItem' || t === 'checkListItem' || t === 'toggleListItem';
    let first = i;
    if (b.type === 'numberedListItem') while (first > 0 && blocks[first - 1].type === 'numberedListItem') first--;
    const ordinal = Number(blocks[first].props?.start ?? 1) + i - first;
    // Markdown has only one start value per list; preserve exceptional starts
    // on a later item with the reversible extension.
    const exceptionalStart = b.type === 'numberedListItem' && first !== i && b.props?.start !== undefined;
    const md = blockMd(b, indent, ordinal, exceptionalStart);
    if (!md && b.type === 'paragraph') {
      parts.push('\n');
      return;
    }
    parts.push((i > 0 && !(list(b.type) && prev?.type === b.type) ? '\n' : '') + md + '\n');
  });
  return parts.join('');
}

export function blocksToMarkdown(blocks: AnyBlock[]): string {
  return renderBlocks(blocks, '').trim() + '\n';
}
