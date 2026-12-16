import type { DocumentEditor } from './databaseBlock';

/**
 * Enter in a page's title starts the body (F10). The caret goes into a new empty paragraph at the top of the page,
 * so what is typed next is never joined to a heading, a list or a table that was there first. An empty paragraph
 * already at the top is used as it is, so pressing Enter twice adds nothing.
 *
 * A page the reader cannot edit, or one paused while a save waits or conflicts, only takes the focus: code can still
 * change a read-only editor, and that paragraph would then be missing from what is saved.
 */
export function startBody(editor: DocumentEditor) {
  if (!editor.isEditable) {
    editor.focus();
    return;
  }
  const first = editor.document[0];
  const empty =
    first?.type === 'paragraph' &&
    Array.isArray(first.content) &&
    first.content.length === 0 &&
    first.children.length === 0;
  if (first && !empty) editor.insertBlocks([{ type: 'paragraph' }], first, 'before');
  const top = editor.document[0];
  if (top) editor.setTextCursorPosition(top, 'start');
  editor.focus();
}
