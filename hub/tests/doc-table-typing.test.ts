// @vitest-environment happy-dom
// The handles round a table go while somebody types in it: BlockNote draws and places them all again at each key.
import { BlockNoteEditor } from '@blocknote/core';
import { TableHandlesExtension } from '@blocknote/core/extensions';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { atlasDocumentSchema } from '../src/docs/databaseBlock';
import { TypingSpot } from '../src/docs/typingSpot';

afterEach(() => void (document.body.innerHTML = ''));

// happy-dom has no layout, and the menu beside a block asks what is under the pointer.
beforeEach(() => void Object.assign(document, { elementsFromPoint: () => [] }));

const table = (...rows: string[][]) => ({
  type: 'table',
  content: { type: 'tableContent', rows: rows.map((cells) => ({ cells })) },
});

function open() {
  const editor = BlockNoteEditor.create({
    schema: atlasDocumentSchema,
    extensions: [TypingSpot()],
    initialContent: [
      { id: 'plan', ...table(['Task', 'Who'], ['Hall', 'Ann'], ['Food', 'Raj']) },
      { id: 'after', type: 'paragraph', content: 'After the table.' },
    ] as never,
  });
  editor.mount(document.body.appendChild(document.createElement('div')));
  const page = editor.domElement!;
  return {
    editor,
    handles: editor.getExtension(TableHandlesExtension)!,
    point: (at: string) => page.querySelector(at)!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })),
    type: () =>
      page.dispatchEvent(
        new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType: 'insertText', data: 'a' }),
      ),
  };
}

test('typing hides the handles, moving the pointer brings them back, and an open menu keeps them', () => {
  const { handles, point, type } = open();
  const shown = () => !!handles.store.state?.show;
  point('td');
  expect(shown()).toBe(true);
  type();
  expect(shown()).toBe(false);
  point('td');
  expect(shown()).toBe(true);
  handles.freezeHandles();
  type();
  expect(shown()).toBe(true);
});

// The handles looked for the cell they were last on. When it had gone, the whole page gave way to an error.
test('handles that come back to a smaller table are on no cell until the pointer is', () => {
  const { editor, handles, point } = open();
  const on = () => (({ show, rowIndex, colIndex }) => ({ show, rowIndex, colIndex }))(handles.store.state!);
  point('tr:last-child td:last-child');
  expect(on()).toEqual({ show: true, rowIndex: 2, colIndex: 1 });
  point('[data-id="after"] p');
  expect(on().show).toBe(false);
  editor.updateBlock('plan', table(['Task', 'Who'], ['Hall', 'Ann']) as never);
  point('.tableWrapper');
  expect(on()).toEqual({ show: true, rowIndex: undefined, colIndex: undefined });
  point('tr:last-child td:last-child');
  expect(on()).toEqual({ show: true, rowIndex: 1, colIndex: 1 });
});
