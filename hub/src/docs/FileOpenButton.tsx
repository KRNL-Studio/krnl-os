import { blockHasType } from '@blocknote/core';
import { useBlockNoteEditor, useComponentsContext, useDictionary, useEditorState } from '@blocknote/react';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import { openFileBlock } from '@/lib/openFile';

/* BlockNote's file block download button, opening the file through `openFile` (src/lib/openFile.ts) so it
   works in the desktop app too. BlockNote's own button calls window.open after resolving the link, which the
   desktop webview drops. `documentToolbarItems` (documentToolbar.tsx) puts it in BlockNote's place. */

export function FileOpenButton() {
  const dictionary = useDictionary();
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor();
  const block = useEditorState({
    editor,
    selector: ({ editor }) => {
      const blocks = editor.getSelection()?.blocks || [editor.getTextCursorPosition().block];
      if (blocks.length !== 1) return undefined;
      const only = blocks[0];
      return blockHasType(only, editor, only.type, { url: 'string' }) ? only : undefined;
    },
  });
  if (block === undefined) return null;
  const tooltips = dictionary.formatting_toolbar.file_download.tooltip as Record<string, string | undefined>;
  const label = tooltips[block.type] || dictionary.formatting_toolbar.file_download.tooltip.file;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label={label}
      mainTooltip={label}
      icon={<Download />}
      onClick={() => {
        editor.focus();
        void openFileBlock(String(block.props.url), editor.resolveFileUrl, { info: toast, error: toast.error });
      }}
    />
  );
}
