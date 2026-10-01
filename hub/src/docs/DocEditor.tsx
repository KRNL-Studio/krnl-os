import { lazy, Suspense } from 'react';
import { useBlockNoteSync } from '@convex-dev/prosemirror-sync/blocknote';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';

const BlockNoteRender = lazy(() => import('./BlockNoteRender').then((m) => ({ default: m.BlockNoteRender })));

export function DocEditor({ docId, editable }: { docId: Id<'docs'>; editable: boolean }) {
  const sync = useBlockNoteSync(api.prosemirror, docId);
  if (sync.isLoading) return <p className="px-3 sm:px-[54px] text-sm text-muted-foreground">Opening…</p>;
  if (!sync.editor) return <p className="px-3 sm:px-[54px] text-sm text-muted-foreground">Preparing the page…</p>;
  return <Suspense fallback={<p className="px-3 sm:px-[54px] text-sm text-muted-foreground">Opening editor…</p>}>
    <BlockNoteRender editor={sync.editor} editable={editable} />
  </Suspense>;
}
