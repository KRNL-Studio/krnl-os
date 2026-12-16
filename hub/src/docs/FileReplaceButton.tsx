import { blockHasType } from '@blocknote/core';
import {
  useBlockNoteEditor,
  useComponentsContext,
  useDictionary,
  useEditorState,
  usePortalElement,
} from '@blocknote/react';
import { Replace } from 'lucide-react';
import { DocumentFilePanel } from './FilePanel';

/* BlockNote's "Replace image" toolbar button, opening the app's own file panel (FilePanel.tsx) rather than
   BlockNote's, which shows the browser's "Choose File  No file chosen" (F43). `documentToolbarItems`
   (documentToolbar.tsx) puts it in BlockNote's place. */

export function FileReplaceButton() {
  const dictionary = useDictionary();
  const Components = useComponentsContext()!;
  const portalElement = usePortalElement();
  const editor = useBlockNoteEditor();
  const block = useEditorState({
    editor,
    selector: ({ editor }) => {
      if (!editor.isEditable) return undefined;
      const blocks = editor.getSelection()?.blocks || [editor.getTextCursorPosition().block];
      if (blocks.length !== 1) return undefined;
      const only = blocks[0];
      return blockHasType(only, editor, only.type, { url: 'string' }) ? only : undefined;
    },
  });
  if (block === undefined) return null;
  const tooltips = dictionary.formatting_toolbar.file_replace.tooltip as Record<string, string | undefined>;
  const label = tooltips[block.type] || dictionary.formatting_toolbar.file_replace.tooltip.file;
  return (
    <Components.Generic.Popover.Root
      onOpenChange={(open) => {
        // Focus goes back to the editor, so on a phone the keyboard and the toolbar stay up.
        if (!open) editor.focus();
      }}
      portalElement={portalElement}
    >
      <Components.Generic.Popover.Trigger>
        <Components.FormattingToolbar.Button className="bn-button" mainTooltip={label} label={label} icon={<Replace />} />
      </Components.Generic.Popover.Trigger>
      <Components.Generic.Popover.Content className="bn-popover-content bn-panel-popover" variant="panel-popover">
        <DocumentFilePanel blockId={block.id} reserveRoom={false} />
      </Components.Generic.Popover.Content>
    </Components.Generic.Popover.Root>
  );
}
