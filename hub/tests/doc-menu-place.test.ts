// @vitest-environment happy-dom
// The slash menu stays open, and still knows what was typed for it, while someone else writes further up the page.
import { BlockNoteEditor } from '@blocknote/core';
import { SuggestionMenu } from '@blocknote/core/extensions';
import { afterEach, expect, test } from 'vitest';
import { atlasDocumentSchema } from '../src/docs/databaseBlock';
import { MenuPlace } from '../src/docs/menuPlace';

afterEach(() => void (document.body.innerHTML = ''));

test('an edit above leaves the open menu open, on the words typed for it', () => {
  const editor = BlockNoteEditor.create({
    schema: atlasDocumentSchema,
    extensions: [MenuPlace()],
    initialContent: [
      { id: 'above', type: 'paragraph', content: 'Doors open at six.' },
      { id: 'here', type: 'paragraph', content: '' },
      { id: 'below', type: 'paragraph', content: 'We leave by nine.' },
    ] as never,
  });
  editor.mount(document.body.appendChild(document.createElement('div')));
  const menu = editor.getExtension(SuggestionMenu)!;
  menu.addSuggestionMenu({ triggerCharacter: '/' });
  editor.setTextCursorPosition('here', 'start');
  menu.openSuggestionMenu('/', { deleteTriggerCharacter: true });
  editor.transact((tr) => tr.insertText('tab'));
  const seen = () => menu.store.state && { show: menu.store.state.show, query: menu.store.state.query };
  expect(seen()).toEqual({ show: true, query: 'tab' });

  editor.transact((tr) => tr.insertText('Tea first. ', 3));
  expect(seen()).toEqual({ show: true, query: 'tab' });
  editor.transact((tr) => tr.insertText('le'));
  expect(seen()).toEqual({ show: true, query: 'table' });
  editor.transact((tr) => tr.insertText('!', tr.doc.content.size - 3));
  expect(seen()).toEqual({ show: true, query: 'table' });

  menu.clearQuery();
  expect(editor.getBlock('here')!.content).toEqual([]);
  expect(JSON.stringify(editor.getBlock('above')!.content)).toContain('Tea first. Doors open at six.');
});
