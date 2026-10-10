import { lazy, Suspense, useEffect, useState } from 'react';
import { sendableSteps } from 'prosemirror-collab';
import { toast } from 'sonner';
import { atlasDocumentSchema, DatabaseBlockContext, type DocumentEditor } from './databaseBlock';
import { useBlockNoteSync } from '@convex-dev/prosemirror-sync/blocknote';
import { PagePicker } from '@/knowledge/PagePicker';
import { useDocumentAttachments } from '@/knowledge/attachments';
import { untilSaved } from './saveState';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';

const BlockNoteRender = lazy(() => import('./BlockNoteRender').then((m) => ({ default: m.BlockNoteRender })));

/** What the page chrome can ask of the editor. */
export type DocEditorHandle = {
  /** Resolves once every local edit has been acknowledged by the server; rejects if that takes too long. */
  flush: () => Promise<void>;
  /** Scrolls a heading block into view. */
  jump: (blockId: string) => void;
  /** Puts the caret in the page body. */
  focus: () => void;
};
export type OutlineItem = { id: string; level: number; text: string };

const DATA_LOSS = 'could not be flushed';

export function DocEditor({
  docId,
  workspaceId,
  projectId,
  editable,
  onReady,
  onOutline,
}: {
  docId: Id<'docs'>;
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'> | null;
  editable: boolean;
  onReady?: (handle: DocEditorHandle | null) => void;
  onOutline?: (items: OutlineItem[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const { uploadFile, resolveFileUrl } = useDocumentAttachments(docId);
  const sync = useBlockNoteSync<DocumentEditor>(api.prosemirror, docId, {
    editorOptions: { uploadFile, resolveFileUrl, schema: atlasDocumentSchema },
    onSyncError: (error) => {
      // Background sync failures are retried by the sync extension; only lost edits need the reader's attention.
      if (error.message.includes(DATA_LOSS))
        toast.error('Some edits did not save. Copy them before you leave this page.');
      else console.warn('Document sync is retrying', error);
    },
  });
  const editor = sync.editor;
  useEffect(() => {
    if (!editor || !onReady) return;
    onReady({
      flush: () => settled(editor),
      jump: (blockId) => scrollToBlock(editor, blockId),
      focus: () => editor.focus(),
    });
    return () => onReady(null);
  }, [editor, onReady]);
  useEffect(() => {
    if (!editor || !onOutline) return;
    let last = '';
    const read = () => {
      const items = outlineOf(editor);
      const key = JSON.stringify(items);
      if (key === last) return;
      last = key;
      onOutline(items);
    };
    read();
    return editor.onChange(read);
  }, [editor, onOutline]);
  if (sync.isLoading) return <p className="px-3 text-base text-muted-foreground sm:px-[54px]">Opening editor…</p>;
  if (!sync.editor) return <p className="px-3 text-base text-muted-foreground sm:px-[54px]">Preparing the page…</p>;
  return (
    <DatabaseBlockContext.Provider value={{ docId, workspaceId, editable }}>
      <Suspense fallback={<p className="px-3 text-base text-muted-foreground sm:px-[54px]">Opening editor…</p>}>
        {editable && open && (
          <div id="document-page-picker" className="mx-3 mb-3 border-y py-3 sm:mx-[54px]">
            <PagePicker
              workspaceId={workspaceId}
              excludeId={docId}
              label="Find a page to insert"
              onSelect={(hit) => {
                sync.editor.createLink(new URL(hit.url, location.origin).href, hit.title);
                sync.editor.focus();
                setOpen(false);
              }}
            />
          </div>
        )}
        <BlockNoteRender
          editor={sync.editor}
          editable={editable}
          projectId={projectId ?? null}
          onInsertLink={() => setOpen((value) => !value)}
          linkPickerOpen={open}
        />
      </Suspense>
    </DatabaseBlockContext.Provider>
  );
}

/**
 * Resolves when the editor has no local steps the server has not acknowledged. The sync
 * extension sends them on every local change; this only waits for those sends to land.
 */
function settled(editor: DocumentEditor) {
  return untilSaved(() => {
    const view = editor.prosemirrorView;
    return !!view && !!sendableSteps(view.state);
  });
}

type AnyBlock = { id: string; type: string; props?: Record<string, unknown>; content?: unknown; children?: AnyBlock[] };

function outlineOf(editor: DocumentEditor): OutlineItem[] {
  const items: OutlineItem[] = [];
  const walk = (blocks: AnyBlock[]) => {
    for (const block of blocks) {
      if (block.type === 'heading') {
        const text = inlineText(block.content);
        if (text) items.push({ id: block.id, level: Number(block.props?.level) || 1, text });
      }
      if (block.children?.length) walk(block.children);
    }
  };
  walk(editor.document);
  return items;
}

function inlineText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => {
      if (typeof part === 'string') return part;
      const node = part as { text?: unknown; content?: unknown };
      if (typeof node.text === 'string') return node.text;
      return inlineText(node.content);
    })
    .join('')
    .trim();
}

function scrollToBlock(editor: DocumentEditor, blockId: string) {
  const element = editor.domElement?.querySelector<HTMLElement>(`[data-id="${CSS.escape(blockId)}"]`);
  element?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
