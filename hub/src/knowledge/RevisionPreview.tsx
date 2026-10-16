import { BlockNoteView } from '@blocknote/shadcn';
import { useCreateBlockNote } from '@blocknote/react';
import { Markdown } from '@/chat/Markdown';
import { useTheme } from '@/lib/theme';
import { atlasDocumentSchema, DatabaseBlockContext, type DocumentEditor } from '@/docs/databaseBlock';
import type { Id } from '../../convex/_generated/dataModel';
import { useDocumentAttachments } from './attachments';
import { revisionContent } from './revisionContent';
import '@/docs/editor.css';

/** A saved revision rendered the way the page shows it, read only. */
export function RevisionPreview({
  docId,
  workspaceId,
  revision,
}: {
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  revision: { blocks?: unknown; markdown?: string | null };
}) {
  const content = revisionContent(revision);
  if (content.kind === 'empty') return <p className="text-base text-muted-foreground">This revision is empty.</p>;
  if (content.kind === 'markdown') return <Markdown body={content.markdown} className="text-base" />;
  return <RevisionBlocks docId={docId} workspaceId={workspaceId} blocks={content.blocks} />;
}

function RevisionBlocks({
  docId,
  workspaceId,
  blocks,
}: {
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  blocks: unknown[];
}) {
  const { resolvedTheme } = useTheme();
  const { resolveFileUrl } = useDocumentAttachments(docId);
  const editor = useCreateBlockNote(
    {
      schema: atlasDocumentSchema,
      resolveFileUrl,
      initialContent: blocks as DocumentEditor['document'],
    },
    [blocks],
  );
  return (
    <DatabaseBlockContext.Provider value={{ docId, workspaceId, editable: false }}>
      <div className="document-editor -mx-3 min-w-0">
        <BlockNoteView
          editor={editor}
          editable={false}
          theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
          sideMenu={false}
          slashMenu={false}
          formattingToolbar={false}
          tableHandles={false}
        />
      </div>
    </DatabaseBlockContext.Provider>
  );
}
