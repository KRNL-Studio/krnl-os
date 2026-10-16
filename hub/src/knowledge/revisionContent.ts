/**
 * How a saved revision is shown: its blocks as the page renders them, its Markdown for an older
 * revision saved before pages had blocks, or a note that it is empty.
 */
export function revisionContent(revision: { blocks?: unknown; markdown?: string | null }) {
  if (Array.isArray(revision.blocks) && revision.blocks.length > 0)
    return { kind: 'blocks' as const, blocks: revision.blocks as unknown[] };
  if (revision.markdown?.trim()) return { kind: 'markdown' as const, markdown: revision.markdown };
  return { kind: 'empty' as const };
}
