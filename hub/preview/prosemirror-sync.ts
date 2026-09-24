/* Stand-in for @convex-dev/prosemirror-sync/blocknote: a local editor with sample content. */
import { useMemo } from 'react';
import { BlockNoteEditor } from '@blocknote/core';
import { docBlocks } from './fixtures';

export function useBlockNoteSync() {
  const editor = useMemo(() => BlockNoteEditor.create({ initialContent: docBlocks }), []);
  return { isLoading: false, editor, create: () => {} };
}
