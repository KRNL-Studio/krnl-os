import { BlockNoteEditor, blockToNode, nodeToBlock } from '@blocknote/core';
import type { Node, Schema } from '@tiptap/pm/model';
import { blocksToMarkdown } from './blocknote';
import { serverDocumentSchema } from '../../shared/databaseBlock';
import { fail } from './access';
let schema: Schema | null = null;
let editor: BlockNoteEditor<any, any, any> | null = null;
const makeEditor = () => BlockNoteEditor.create({ schema: serverDocumentSchema });
export const documentSchema = () => (schema ??= (editor ??= makeEditor()).pmSchema);

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hasOwn = (value: object, key: PropertyKey) => Object.prototype.hasOwnProperty.call(value, key);
function fields(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key))) fail('bad_request', 'Unknown document content field');
}
function inlineContent(value: unknown, links = true) {
  if (typeof value === 'string') return;
  if (!Array.isArray(value)) fail('bad_request', 'Invalid inline content');
  const styles = editor!.schema.styleSchema as Record<string, { propSchema: 'boolean' | 'string' }>;
  for (const item of value) {
    if (typeof item === 'string') continue;
    if (!object(item)) fail('bad_request', 'Invalid inline content');
    if (item.type === 'link' && links) {
      fields(item, ['type', 'href', 'content']);
      if (typeof item.href !== 'string') fail('bad_request', 'Invalid document link');
      inlineContent(item.content, false);
    } else if (item.type === 'mention' && links) {
      // A person or agent named with @ (KOB-60): who it is, and what they were called when named.
      fields(item, ['type', 'props', 'content']);
      const props = item.props;
      if (!object(props)) fail('bad_request', 'Invalid mention');
      fields(props, ['memberId', 'name']);
      if (
        typeof props.memberId !== 'string' ||
        !/^[a-z0-9]{10,64}$/.test(props.memberId) ||
        typeof props.name !== 'string' ||
        props.name.length > 200 ||
        (item.content !== undefined && (!Array.isArray(item.content) || item.content.length))
      )
        fail('bad_request', 'Invalid mention');
    } else if (item.type === 'text') {
      fields(item, ['type', 'text', 'styles']);
      if (typeof item.text !== 'string' || (item.styles !== undefined && !object(item.styles)))
        fail('bad_request', 'Invalid styled text');
      for (const [key, style] of Object.entries(item.styles ?? {})) {
        if (!styles[key] || typeof style !== styles[key].propSchema)
          fail('bad_request', 'Unsupported or invalid text style');
      }
    } else fail('bad_request', 'Unsupported inline content type');
  }
}
function tableContent(value: unknown) {
  if (
    !object(value) ||
    value.type !== 'tableContent' ||
    !Array.isArray(value.rows) ||
    !value.rows.length ||
    value.rows.length > 1000
  )
    fail('bad_request', 'Invalid table content');
  fields(value, ['type', 'rows', 'columnWidths', 'headerRows', 'headerCols']);
  for (const key of ['headerRows', 'headerCols'])
    if (
      value[key] !== undefined &&
      (!Number.isSafeInteger(value[key]) || Number(value[key]) < 0 || Number(value[key]) > 1000)
    )
      fail('bad_request', 'Invalid table header');
  if (
    value.columnWidths !== undefined &&
    (!Array.isArray(value.columnWidths) ||
      value.columnWidths.length > 1000 ||
      value.columnWidths.some(
        (width) =>
          width !== null && (typeof width !== 'number' || !Number.isFinite(width) || width <= 0 || width > 20_000),
      ))
  )
    fail('bad_request', 'Invalid table column widths');
  let cells = 0;
  for (const row of value.rows) {
    if (
      !object(row) ||
      !Array.isArray(row.cells) ||
      !row.cells.length ||
      row.cells.length > 1000 ||
      (cells += row.cells.length) > 10_000
    )
      fail('bad_request', 'Invalid table row');
    fields(row, ['cells']);
    for (const cell of row.cells) {
      if (cell === null) continue;
      if (!object(cell)) {
        inlineContent(cell);
        continue;
      }
      fields(cell, ['type', 'content', 'props']);
      if (cell.type !== 'tableCell') fail('bad_request', 'Invalid table cell');
      if (cell.content !== undefined) inlineContent(cell.content);
      if (cell.props !== undefined) {
        if (!object(cell.props)) fail('bad_request', 'Invalid table cell props');
        fields(cell.props, ['colspan', 'rowspan', 'backgroundColor', 'textColor', 'textAlignment']);
        for (const [key, prop] of Object.entries(cell.props)) {
          if (key === 'colspan' || key === 'rowspan') {
            if (!Number.isSafeInteger(prop) || Number(prop) < 1 || Number(prop) > 1000)
              fail('bad_request', 'Invalid table cell span');
          } else if (
            typeof prop !== 'string' ||
            (key === 'textAlignment' && !['left', 'center', 'right', 'justify'].includes(prop))
          )
            fail('bad_request', 'Invalid table cell style');
        }
      }
    }
  }
}

/** Validate before conversion: BlockNote otherwise silently drops unknown props. */
function validateBlocks(blocks: unknown[], ids = new Set<string>(), depth = 0, count = { value: 0 }) {
  documentSchema();
  const specs = editor!.schema.blockSchema as Record<
    string,
    { content: string; propSchema: Record<string, { default: unknown; type?: string; values?: readonly unknown[] }> }
  >;
  if (depth > 32 || !Array.isArray(blocks)) fail('bad_request', 'Invalid document nesting');
  for (const value of blocks) {
    if (++count.value > 10_000 || !value || typeof value !== 'object' || Array.isArray(value))
      fail('bad_request', 'Invalid document blocks');
    const b = value as Record<string, unknown>;
    if (Object.keys(b).some((k) => !['id', 'type', 'props', 'content', 'children'].includes(k)))
      fail('bad_request', 'Unknown block field');
    if (typeof b.type !== 'string' || !hasOwn(specs, b.type)) fail('bad_request', 'Unsupported block type');
    if (b.id !== undefined) {
      if (typeof b.id !== 'string' || !b.id || b.id.length > 200 || ids.has(b.id))
        fail('bad_request', 'Block IDs must be nonempty and unique');
      ids.add(b.id);
    }
    if (b.props !== undefined) {
      if (!b.props || typeof b.props !== 'object' || Array.isArray(b.props)) fail('bad_request', 'Invalid block props');
      for (const [key, prop] of Object.entries(b.props)) {
        const spec = specs[b.type].propSchema[key];
        if (
          !hasOwn(specs[b.type].propSchema, key) ||
          !spec ||
          (prop !== undefined && typeof prop !== (spec.type ?? typeof spec.default)) ||
          (typeof prop === 'number' && !Number.isFinite(prop)) ||
          (spec.values && !spec.values.includes(prop))
        )
          fail('bad_request', `Invalid ${b.type} property: ${key}`);
      }
    }
    if (b.content !== undefined) {
      if (specs[b.type].content === 'table') tableContent(b.content);
      else if (specs[b.type].content === 'none') {
        if (b.content !== '' && (!Array.isArray(b.content) || b.content.length))
          fail('bad_request', 'This block has no text content');
      } else {
        inlineContent(b.content);
        if (
          specs[b.type].content === 'plain' &&
          Array.isArray(b.content) &&
          b.content.some(
            (c) =>
              typeof c !== 'string' && (!object(c) || c.type !== 'text' || Object.values(c.styles ?? {}).some(Boolean)),
          )
        )
          fail('bad_request', 'Plain blocks cannot carry inline formatting');
      }
    }
    if (b.children !== undefined) validateBlocks(b.children as unknown[], ids, depth + 1, count);
  }
}

export function checkDocument(doc: Node) {
  doc.check();
  if (doc.type.name !== 'doc' || doc.childCount !== 1 || doc.firstChild?.type.name !== 'blockGroup')
    fail('bad_request', 'Invalid document structure');
  const ids = new Set<string>();
  doc.descendants((node) => {
    if (node.type.isInGroup('bnBlock')) {
      const id: unknown = node.attrs.id;
      if (typeof id !== 'string' || !id || id.length > 200 || ids.has(id))
        fail('bad_request', 'Block IDs must be nonempty and unique');
      ids.add(id);
      if (ids.size > 10_000) fail('bad_request', 'Too many document blocks');
    }
  });
  if (JSON.stringify(doc.toJSON()).length > 2_000_000) fail('bad_request', 'Document is too large');
  return doc;
}

/** A linked database's name, view name and URL are looked up for each reader (databaseLinked.describe),
 *  so they are never stored in a page. Stored values are blanked; the defaults are empty too. */
export function withoutDerivedLinkProps(blocks: unknown[]): unknown[] {
  return blocks.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const block = item as { type?: unknown; props?: Record<string, unknown>; children?: unknown[] };
    const out: Record<string, unknown> = { ...block };
    if (block.type === 'databaseView' && block.props) {
      out.props = { ...block.props, databaseName: '', viewName: '', url: '' };
    }
    if (Array.isArray(block.children)) out.children = withoutDerivedLinkProps(block.children);
    return out;
  });
}

/** The text a block shows itself, without its children, for naming it in an error. */
function ownText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(ownText).join('');
  if (!object(value)) return '';
  if (typeof value.text === 'string') return value.text;
  if (value.content !== undefined) return ownText(value.content);
  if (Array.isArray(value.rows)) return value.rows.map(ownText).join(' ');
  if (Array.isArray(value.cells)) return value.cells.map(ownText).join(' | ');
  return '';
}

/** Names a block that cannot be stored: its position, its type and the first 80 characters of its text. */
function blockFailure(value: unknown, position: string) {
  const block = value as { type: string; content?: unknown };
  const text = ownText(block.content).replace(/\r?\n/g, ' ');
  const start = text.length > 80 ? `${text.slice(0, 80)}...` : text;
  return `Invalid document block content in block ${position} (${block.type})${start ? `: "${start}"` : ''}`;
}

/** Converts and checks one block and its children, and fails naming the first that cannot be stored.
 *  A block is named by its position: its index from 1, after its parents' indexes (2.1 is the first
 *  child of block 2). Only a refused document is checked this way, so valid writes pay for one check. */
function locateBlock(value: unknown, position: string, s: Schema): void {
  try {
    blockToNode(value as never, s as never).check();
  } catch (error) {
    if (error instanceof Error && error.name === 'ConvexError') throw error;
    // A child that cannot be stored names itself; otherwise the block does.
    for (const [i, child] of ((value as { children?: unknown[] }).children ?? []).entries())
      locateBlock(child, `${position}.${i + 1}`, s);
    fail('bad_request', blockFailure(value, position));
  }
}

export function blocksNode(blocks: unknown[]): Node {
  validateBlocks(blocks);
  const s = documentSchema();
  const values = blocks.length ? withoutDerivedLinkProps(blocks) : [{ type: 'paragraph', content: [] }];
  try {
    return checkDocument(
      s.node('doc', null, [
        s.node(
          'blockGroup',
          null,
          values.map((b) => blockToNode(b as never, s as never)),
        ),
      ]),
    );
  } catch (error) {
    if (error instanceof Error && error.name === 'ConvexError') throw error;
    values.forEach((value, i) => locateBlock(value, `${i + 1}`, s));
    fail('bad_request', 'Invalid document block content');
  }
}

export function parseDocument(content: string) {
  if (content.length > 2_000_000) fail('bad_request', 'Document is too large');
  try {
    return checkDocument(documentSchema().nodeFromJSON(JSON.parse(content)));
  } catch (error) {
    if (error instanceof Error && error.name === 'ConvexError') throw error;
    fail('bad_request', 'Invalid document content');
  }
}

export function documentBlocks(doc: Node): unknown[] {
  const blocks: unknown[] = [];
  doc.firstChild?.forEach((n) => blocks.push(nodeToBlock(n as never, doc as never)));
  // BlockNote represents unset column widths as undefined array entries;
  // transport/storage uses null for these, and omits undefined object fields.
  return withoutDerivedLinkProps(JSON.parse(JSON.stringify(blocks)));
}
export function documentMarkdown(doc: Node) {
  return blocksToMarkdown(documentBlocks(doc) as Parameters<typeof blocksToMarkdown>[0]);
}
