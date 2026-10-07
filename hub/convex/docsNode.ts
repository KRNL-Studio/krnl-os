'use node';
import { v } from 'convex/values';
import { Transform } from '@tiptap/pm/transform';
import { internal } from './_generated/api';
import { internalAction } from './_generated/server';
import type { Doc } from './_generated/dataModel';
import { documentCaller, documentResultValidator, type DocumentResult } from './prosemirror';
import schema from './schema';
import { markdownToBlocks } from './lib/blocknote';
import { blocksNode, parseDocument, documentBlocks, documentMarkdown } from './lib/document';
import { fail } from './lib/access';
const input = { markdown: v.optional(v.string()), blocks: v.optional(v.array(v.any())) };

export const prepareDocument = internalAction({
  args: input,
  returns: v.object({ content: v.string(), markdown: v.string(), blocks: v.array(v.any()) }),
  handler: async (_ctx, a): Promise<{ content: string; markdown: string; blocks: unknown[] }> => {
    if ((a.blocks === undefined) === (a.markdown === undefined))
      fail('bad_request', 'Provide exactly one of markdown or blocks');
    if (a.markdown !== undefined && a.markdown.length > 900_000) fail('bad_request', 'Document is too large');
    const doc = blocksNode(a.blocks ?? markdownToBlocks(a.markdown!));
    return { content: JSON.stringify(doc.toJSON()), markdown: documentMarkdown(doc), blocks: documentBlocks(doc) };
  },
});
export const readDocument = internalAction({
  args: { docId: v.id('docs'), ...documentCaller },
  returns: v.object({
    doc: schema.doc('docs'),
    revision: v.number(),
    baseVersion: v.number(),
    markdown: v.string(),
    blocks: v.array(v.any()),
  }),
  handler: async (ctx, a): Promise<DocumentResult & { doc: Doc<'docs'> }> => {
    const raw: DocumentResult & { doc: Doc<'docs'>; content: string } = await ctx.runMutation(
      internal.prosemirror.authorizeDocument,
      a,
    );
    const { content: _content, ...result } = raw;
    return result;
  },
});
export const writeDocument = internalAction({
  args: {
    docId: v.id('docs'),
    ...documentCaller,
    ...input,
    mode: v.optional(v.union(v.literal('replace'), v.literal('append'))),
    expectedRevision: v.optional(v.number()),
    baseVersion: v.optional(v.number()),
    reason: v.optional(v.string()),
  },
  returns: documentResultValidator,
  handler: async (ctx, a): Promise<DocumentResult> => {
    if (a.mode !== 'append' && a.expectedRevision === undefined && a.baseVersion === undefined)
      fail('bad_request', 'Replacement requires expectedRevision or baseVersion');
    const auth = { docId: a.docId, tokenHash: a.tokenHash, agent: a.agent, mcpTokenHash: a.mcpTokenHash };
    await ctx.runMutation(internal.prosemirror.authorizeDocument, { ...auth, edit: true });
    const prepared = await ctx.runAction(internal.docsNode.prepareDocument, { markdown: a.markdown, blocks: a.blocks });
    const incoming = parseDocument(prepared.content).firstChild!;
    const canRetry = a.mode === 'append' && a.expectedRevision === undefined && a.baseVersion === undefined;
    for (let attempt = 0; ; attempt++) {
      const live = await ctx.runMutation(internal.prosemirror.authorizeDocument, { ...auth, edit: true });
      const doc = parseDocument(live.content);
      const tr = new Transform(doc);
      const end = 1 + doc.firstChild!.content.size;
      if (a.mode === 'append') tr.insert(end, incoming.content);
      else tr.replaceWith(1, end, incoming.content);
      try {
        return await ctx.runMutation(internal.prosemirror.commitDocument, {
          ...auth,
          expectedRevision: a.expectedRevision,
          baseVersion: a.baseVersion ?? live.baseVersion,
          steps: tr.steps.map((s) => JSON.stringify(s.toJSON())),
          content: JSON.stringify(tr.doc.toJSON()),
          reason: a.reason,
        });
      } catch (error) {
        if (!canRetry || attempt >= 2 || (error as { data?: { code?: string } })?.data?.code !== 'conflict')
          throw error;
      }
    }
  },
});
export const refreshMarkdown = internalAction({
  args: { docId: v.id('docs') },
  returns: v.null(),
  handler: async (ctx, { docId }) => {
    await ctx.runMutation(internal.docs.saveMarkdown, { docId, markdown: '' });
    return null;
  },
});
// Compatibility endpoint, now carrying the caller through to the final commit.
export const writeMarkdown = internalAction({
  args: {
    docId: v.id('docs'),
    markdown: v.string(),
    mode: v.union(v.literal('replace'), v.literal('append')),
    ...documentCaller,
    expectedRevision: v.optional(v.number()),
    baseVersion: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, a) => {
    await ctx.runAction(internal.docsNode.writeDocument, a);
    return null;
  },
});
export const seed = internalAction({
  args: { docId: v.id('docs'), markdown: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { docId, markdown }) => {
    const prepared = await ctx.runAction(internal.docsNode.prepareDocument, { markdown: markdown ?? '' });
    await ctx.runMutation(internal.prosemirror.initialize, { docId, content: prepared.content });
    return null;
  },
});
