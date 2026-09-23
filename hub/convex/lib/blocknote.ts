/*
 * Markdown <-> BlockNote blocks, without a DOM.
 *
 * BlockNote's own converters go through HTML and need jsdom, which the server
 * runtime cannot load. Agents read and write docs as Markdown, so this does the
 * two directions directly: remark's syntax tree in, plain text out. It covers
 * what a doc is made of — headings, paragraphs, lists (nested, numbered,
 * checklists), quotes, code, dividers, images — plus bold, italic, strike,
 * code and links inline. Anything else degrades to a paragraph of its text.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import type { Root, RootContent, PhrasingContent, ListItem, List } from 'mdast';

type Styles = { bold?: true; italic?: true; strike?: true; code?: true };
type Text = { type: 'text'; text: string; styles: Styles };
type Link = { type: 'link'; href: string; content: Text[] };
type Inline = Text | Link;
export type Block = {
  type: string;
  props?: Record<string, unknown>;
  content?: Inline[] | string;
  children?: Block[];
};

// ------------------------------------------------------------ markdown -> blocks

function inline(nodes: PhrasingContent[], styles: Styles = {}): Inline[] {
  const out: Inline[] = [];
  for (const n of nodes) {
    switch (n.type) {
      case 'text':
        out.push({ type: 'text', text: n.value, styles: { ...styles } });
        break;
      case 'strong':
        out.push(...inline(n.children, { ...styles, bold: true }));
        break;
      case 'emphasis':
        out.push(...inline(n.children, { ...styles, italic: true }));
        break;
      case 'delete':
        out.push(...inline(n.children, { ...styles, strike: true }));
        break;
      case 'inlineCode':
        out.push({ type: 'text', text: n.value, styles: { ...styles, code: true } });
        break;
      case 'break':
        out.push({ type: 'text', text: '\n', styles: { ...styles } });
        break;
      case 'link': {
        const content = inline(n.children, styles).flatMap((c) => (c.type === 'text' ? [c] : c.content));
        out.push({ type: 'link', href: n.url, content: content.length ? content : [{ type: 'text', text: n.url, styles: {} }] });
        break;
      }
      case 'image':
        out.push({ type: 'text', text: n.alt || n.url, styles: { ...styles } });
        break;
      default:
        if ('value' in n && typeof n.value === 'string') out.push({ type: 'text', text: n.value, styles: { ...styles } });
        else if ('children' in n) out.push(...inline(n.children as PhrasingContent[], styles));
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
  return list.children.map((item: ListItem) => {
    const type = typeof item.checked === 'boolean' ? 'checkListItem' : list.ordered ? 'numberedListItem' : 'bulletListItem';
    const [first, ...rest] = item.children;
    const content = first && first.type === 'paragraph' ? inline(first.children) : [];
    const children = (first && first.type !== 'paragraph' ? item.children : rest).flatMap(block);
    return {
      type,
      props: type === 'checkListItem' ? { checked: !!item.checked } : undefined,
      content,
      children,
    };
  });
}

function block(node: RootContent): Block[] {
  switch (node.type) {
    case 'heading':
      return [{ type: 'heading', props: { level: Math.min(3, node.depth) }, content: inline(node.children) }];
    case 'paragraph': {
      const only = node.children.length === 1 ? node.children[0] : null;
      if (only && only.type === 'image') return [{ type: 'image', props: { url: only.url, caption: only.alt ?? '' } }];
      return [{ type: 'paragraph', content: inline(node.children) }];
    }
    case 'list':
      return listBlocks(node);
    case 'code':
      return [{ type: 'codeBlock', props: { language: node.lang ?? 'text' }, content: node.value }];
    case 'blockquote':
      return [{ type: 'quote', content: node.children.flatMap((c) => (c.type === 'paragraph' ? inline(c.children) : [{ type: 'text' as const, text: textOf(c), styles: {} }])) }];
    case 'thematicBreak':
      return [{ type: 'divider' }];
    case 'table':
      return node.children.map((row) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: row.children.map((cell) => textOf(cell as RootContent)).join(' | '), styles: {} }],
      }));
    default: {
      const text = textOf(node);
      return text ? [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }] : [];
    }
  }
}

export function markdownToBlocks(markdown: string): Block[] {
  const tree = unified().use(remarkParse).use(remarkGfm).parse(markdown) as Root;
  const blocks = tree.children.flatMap(block);
  return blocks.length ? blocks : [{ type: 'paragraph', content: [] }];
}

// ------------------------------------------------------------ blocks -> markdown

type AnyInline = { type: string; text?: string; styles?: Record<string, unknown>; href?: string; content?: AnyInline[] };
type AnyBlock = { type: string; props?: Record<string, unknown>; content?: unknown; children?: AnyBlock[] };

function escape(text: string) {
  return text.replace(/([\\`*_[\]])/g, '\\$1');
}

function inlineMd(content: unknown): string {
  if (typeof content === 'string') return escape(content);
  if (!Array.isArray(content)) return '';
  return (content as AnyInline[])
    .map((c) => {
      if (c.type === 'link') return `[${inlineMd(c.content ?? [])}](${c.href ?? ''})`;
      if (c.type !== 'text') return '';
      const s = c.styles ?? {};
      let t = s.code ? '`' + (c.text ?? '') + '`' : escape(c.text ?? '');
      if (!t.trim()) return t;
      if (s.strike) t = `~~${t}~~`;
      if (s.italic) t = `*${t}*`;
      if (s.bold) t = `**${t}**`;
      return t;
    })
    .join('')
    .replace(/\n/g, '  \n');
}

function blockMd(b: AnyBlock, depth: number, index: number): string {
  const pad = '  '.repeat(depth);
  const kids = (b.children ?? []).map((c, i) => blockMd(c, depth + 1, i)).filter(Boolean).join('\n');
  const withKids = (line: string) => (kids ? `${line}\n${kids}` : line);
  const p = b.props ?? {};
  switch (b.type) {
    case 'heading':
      return withKids(`${pad}${'#'.repeat(Number(p.level) || 1)} ${inlineMd(b.content)}`);
    case 'bulletListItem':
    case 'toggleListItem':
      return withKids(`${pad}- ${inlineMd(b.content)}`);
    case 'numberedListItem':
      return withKids(`${pad}${index + 1}. ${inlineMd(b.content)}`);
    case 'checkListItem':
      return withKids(`${pad}- [${p.checked ? 'x' : ' '}] ${inlineMd(b.content)}`);
    case 'quote':
      return withKids(`${pad}> ${inlineMd(b.content)}`);
    case 'codeBlock': {
      const text = Array.isArray(b.content) ? (b.content as AnyInline[]).map((c) => c.text ?? '').join('') : String(b.content ?? '');
      const lang = p.language && p.language !== 'text' ? String(p.language) : '';
      return withKids(`${pad}\`\`\`${lang}\n${text}\n${pad}\`\`\``);
    }
    case 'divider':
      return `${pad}---`;
    case 'image':
    case 'video':
    case 'audio':
    case 'file':
      return p.url ? `${pad}![${String(p.caption ?? p.name ?? '')}](${String(p.url)})` : '';
    case 'table': {
      const rows = ((b.content as { rows?: { cells: unknown[] }[] })?.rows ?? []).map(
        (r) => '| ' + r.cells.map((cell) => inlineMd((cell as { content?: unknown })?.content ?? cell)).join(' | ') + ' |',
      );
      if (rows.length) rows.splice(1, 0, '|' + ' --- |'.repeat((rows[0].match(/\|/g)?.length ?? 2) - 1));
      return rows.map((r) => pad + r).join('\n');
    }
    default: {
      // A paragraph that merely starts like markdown syntax must stay a paragraph.
      const text = inlineMd(b.content).replace(/^(#{1,6}\s|[-+]\s|>|\d+[.)]\s)/, '\\$1');
      return withKids(pad + text);
    }
  }
}

export function blocksToMarkdown(blocks: AnyBlock[]): string {
  const parts: string[] = [];
  blocks.forEach((b, i) => {
    // Consecutive list items of one kind stay one list; everything else gets a blank line.
    const prev = blocks[i - 1];
    const list = (t?: string) => t === 'bulletListItem' || t === 'numberedListItem' || t === 'checkListItem' || t === 'toggleListItem';
    let index = 0;
    if (b.type === 'numberedListItem') for (let j = i - 1; j >= 0 && blocks[j].type === 'numberedListItem'; j--) index++;
    const md = blockMd(b, 0, index);
    if (!md && b.type === 'paragraph') {
      parts.push('\n');
      return;
    }
    parts.push((i > 0 && !(list(b.type) && prev?.type === b.type) ? '\n' : '') + md + '\n');
  });
  return parts.join('').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
