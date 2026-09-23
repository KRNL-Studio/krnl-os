'use node';

import { v } from 'convex/values';
import { BlockNoteEditor, blockToNode, nodeToBlock } from '@blocknote/core';
import type { Node, Schema } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { internal } from './_generated/api';
import { internalAction } from './_generated/server';
import { prosemirrorSync } from './prosemirror';
import { blocksToMarkdown, markdownToBlocks, type Block } from './lib/blocknote';

// BlockNote builds its schema without a DOM; the editor is only a schema here.
let schema: Schema | null = null;
const pm = () => (schema ??= BlockNoteEditor.create().pmSchema as unknown as Schema);

function toNode(markdown: string): Node {
  const s = pm();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const nodes = markdownToBlocks(markdown).map((b: Block) => blockToNode(b as any, s as any) as unknown as Node);
  return s.node('doc', null, [s.node('blockGroup', null, nodes)]);
}

function toMarkdown(doc: Node): string {
  const s = pm();
  const blocks: unknown[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  doc.firstChild?.forEach((n) => blocks.push(nodeToBlock(n as any, s as any)));
  return blocksToMarkdown(blocks as Parameters<typeof blocksToMarkdown>[0]);
}

/** Rebuild a doc's cached Markdown from the live document. */
export const refreshMarkdown = internalAction({
  args: { docId: v.id('docs') },
  returns: v.null(),
  handler: async (ctx, { docId }) => {
    const { doc } = await prosemirrorSync.getDoc(ctx, docId, pm());
    await ctx.runMutation(internal.docs.saveMarkdown, { docId, markdown: toMarkdown(doc) });
    return null;
  },
});

/** Write Markdown into the live document: replace it, or append to the end.
 *  It goes through the same step history as typing, so an open editor sees it
 *  arrive rather than being overwritten. */
export const writeMarkdown = internalAction({
  args: { docId: v.id('docs'), markdown: v.string(), mode: v.union(v.literal('replace'), v.literal('append')) },
  returns: v.null(),
  handler: async (ctx, { docId, markdown, mode }) => {
    const incoming = toNode(markdown).firstChild!;
    const doc = await prosemirrorSync.transform(ctx, docId, pm(), (current) => {
      const tr = new Transform(current);
      const group = current.firstChild!;
      // Inside the top-level blockGroup: 1 is its start, 1 + size its end.
      if (mode === 'replace') tr.replaceWith(1, 1 + group.content.size, incoming.content);
      else tr.insert(1 + group.content.size, incoming.content);
      return tr;
    });
    await ctx.runMutation(internal.docs.saveMarkdown, { docId, markdown: toMarkdown(doc) });
    return null;
  },
});

/** Give a brand-new doc its first content, from Markdown or empty. */
export const seed = internalAction({
  args: { docId: v.id('docs'), markdown: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { docId, markdown }) => {
    await prosemirrorSync.create(ctx, docId, toNode(markdown ?? '').toJSON());
    return null;
  },
});
