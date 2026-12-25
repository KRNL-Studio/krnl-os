import { createExtension } from '@blocknote/core';
import { TableHandlesExtension } from '@blocknote/core/extensions';
import { Plugin, Selection, TextSelection, type Command } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { isMac } from '@/lib/keys';

/**
 * To the end of the page: ⌘↓ or ⌘End on a Mac, Ctrl+End elsewhere, and with Shift the selection reaches there.
 * BlockNote draws an empty space after the last block that takes no caret. The browser put the caret behind it, and
 * the first letters typed next were lost or landed where the caret had been.
 */
const toTheEnd = (extend: boolean): Command => (state, dispatch) => {
  const end = Selection.atEnd(state.doc);
  dispatch?.(
    state.tr
      .setSelection(extend ? TextSelection.between(state.selection.$anchor, end.$head) : end)
      .scrollIntoView(),
  );
  return true;
};

/**
 * What typing needs from the block the caret is in. A long page leaves out the blocks far from the screen (page.css),
 * and the browser counts a new block as far away until its next frame: a letter typed straight after Enter was
 * dropped. So the block with the caret is marked, in the same step that makes it, and is always drawn.
 */
export const TypingSpot = createExtension(({ editor }) => ({
  key: 'typingSpot',
  mount() {
    // Handles that were away come back to the cell they were last on. If the table has lost that cell since, BlockNote
    // throws while it draws them, and the page gives way to an error. So they are on no cell until the pointer is.
    const store = editor.getExtension(TableHandlesExtension)?.store;
    return store?.subscribe(() => {
      const at = store.state;
      if (at?.rowIndex === undefined || at.colIndex === undefined) return;
      if (at.block.content.rows[at.rowIndex]?.cells[at.colIndex]) return;
      store.setState({ ...at, rowIndex: undefined, colIndex: undefined });
    });
  },
  prosemirrorPlugins: [
    new Plugin({
      props: {
        decorations({ doc, selection: { $head } }) {
          // The page, its list of blocks, then the block itself: anything nested is inside that one.
          if ($head.depth < 2) return null;
          return DecorationSet.create(doc, [Decoration.node($head.before(2), $head.after(2), { 'data-caret': '' })]);
        },
        handleDOMEvents: {
          // BlockNote draws and places a table's handles again at each key. They go while somebody types, and the
          // pointer brings them back. A handle with its menu open stays.
          beforeinput() {
            editor.getExtension(TableHandlesExtension)?.hideHandlesIfNotFrozen();
            return false;
          },
        },
        handleKeyDown(view, e) {
          const app = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
          if (!app || e.altKey || !(e.key === 'End' || (isMac && e.key === 'ArrowDown'))) return false;
          return toTheEnd(e.shiftKey)(view.state, view.dispatch);
        },
      },
    }),
  ],
}));
