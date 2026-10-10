import { lazy, Suspense, useState } from 'react';
import { atlasDocumentSchema, DatabaseBlockContext, type DocumentEditor } from './databaseBlock';
import { useBlockNoteSync } from '@convex-dev/prosemirror-sync/blocknote';
import { PagePicker } from '@/knowledge/PagePicker';
import { useDocumentAttachments } from '@/knowledge/attachments';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';

const BlockNoteRender = lazy(() => import('./BlockNoteRender').then((m) => ({ default: m.BlockNoteRender })));

export function DocEditor({
  docId,
  workspaceId,
  editable,
}: {
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  editable: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { uploadFile, resolveFileUrl } = useDocumentAttachments(docId);
  const sync = useBlockNoteSync<DocumentEditor>(api.prosemirror, docId, { editorOptions: { uploadFile, resolveFileUrl, schema: atlasDocumentSchema } });
  if (sync.isLoading) return <p className="px-3 text-base text-muted-foreground sm:px-[54px]">Opening editor…</p>;
  if (!sync.editor) return <p className="px-3 text-base text-muted-foreground sm:px-[54px]">Preparing the page…</p>;
  const editor = sync.editor;
  return (
    <DatabaseBlockContext.Provider value={{ docId, workspaceId, editable }}>
    <Suspense fallback={<p className="px-3 text-base text-muted-foreground sm:px-[54px]">Opening editor…</p>}>
      {editable && (
        <>
          {open && (
            <div id="document-page-picker" className="mx-3 mb-3 border-y py-3 sm:mx-[54px]">
              <PagePicker
                workspaceId={workspaceId}
                excludeId={docId}
                label="Find a page to insert"
                onSelect={(hit) => {
                  editor.createLink(new URL(hit.url, location.origin).href, hit.title);
                  editor.focus();
                  setOpen(false);
                }}
              />
            </div>
          )}
        </>
      )}
      <BlockNoteRender
        editor={editor}
        editable={editable}
        onInsertLink={() => setOpen((value) => !value)}
        linkPickerOpen={open}
      />
    </Suspense>
    </DatabaseBlockContext.Provider>
  );
}
