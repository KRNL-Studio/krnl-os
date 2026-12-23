import type { DocumentEditor } from './databaseBlock';

/**
 * Enter in a page's title starts the body (F10): the caret goes to the start of the page's first block that takes
 * text (a paragraph, a heading, a list item, a quote, code, or a table's first cell). A block with no text of its
 * own (an image, a file, a divider, a database view) is passed over. A new page is one empty paragraph, so the
 * caret lands there.
 *
 * Nothing is written. Renaming a page and pressing Enter is not an edit of its body, so an approved page stays
 * approved and no revision is saved until the person types something.
 *
 * A page the reader cannot edit, or one paused while a save waits or conflicts, only takes the focus.
 */
export function startBody(editor: DocumentEditor) {
  if (editor.isEditable) {
    const first = editor.document.find((block) => editor.schema.blockSchema[block.type]?.content !== 'none');
    if (first) editor.setTextCursorPosition(first, 'start');
  }
  editor.focus();
}

/**
 * After a file block gets its file (FilePanel.tsx) the caret goes on past it, as BlockNote's slash menu does: to the
 * start of the next block that takes text, in page order (out of a list item when the block is its last child), or
 * to a new paragraph at the end when none follows. The editor takes the focus back from the panel, which is gone, so
 * typing carries on.
 */
export function caretAfter(editor: DocumentEditor, blockId: string) {
  /** The block after `id` in page order, leaving its parents as needed, past blocks that take no text. */
  const following = (id: string): ReturnType<DocumentEditor['getNextBlock']> => {
    for (let at = id; ; ) {
      const next = editor.getNextBlock(at);
      if (next) return editor.schema.blockSchema[next.type]?.content === 'none' ? following(next.id) : next;
      const parent = editor.getParentBlock(at);
      if (!parent) return undefined;
      at = parent.id;
    }
  };
  let next = following(blockId);
  if (!next) {
    const last = editor.document[editor.document.length - 1];
    if (last) [next] = editor.insertBlocks([{ type: 'paragraph' }], last, 'after');
  }
  // Focus first so the browser puts the new selection in an active editor.
  // On a phone, placing it while the picker still has focus can lose the first keystrokes.
  editor.focus();
  if (next) editor.setTextCursorPosition(next, 'start');
}
