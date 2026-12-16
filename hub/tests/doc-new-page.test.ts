// @vitest-environment happy-dom
// A new page is blank whichever way it is made, and Enter in its title starts the body (F10). Before, Knowledge's
// "Page" and N made a page holding the Note template's two headings, and Enter put the caret at the start of the
// first one, so the next sentence was joined to the heading ("…dark grounds.Notes").
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlockNoteEditor } from '@blocknote/core';
import { expect, test } from 'vitest';
import { atlasDocumentSchema } from '../src/docs/databaseBlock';
import { startBody } from '../src/docs/startBody';

// happy-dom replaces URL, so the path is built with Node's own helpers.
const source = (path: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src', path), 'utf8');

test('every way to make a page makes a blank one with docs.create; only a template page has sections', () => {
  const library = source('docs/DocsPage.tsx');
  // Knowledge's Page item, its N shortcut and its empty state call newDoc() with no template.
  expect(library).toMatch(/const newDoc = async \(template\?: Exclude<DocType, 'note'>\)/);
  expect(library).toMatch(/if \(!template\) docId = await createDoc\(\{ workspaceId: w\.workspace\._id, projectId: pid \}\);/);
  expect(library).toContain("{ id: 'page', label: 'Page', icon: FileText, shortcut: 'doc.new', onSelect: () => void newDoc() }");
  expect(library).not.toMatch(/templates\.note|template: DocType = 'note'/);
  // The command menu (New doc) and a folder's New page already did.
  expect(source('shell/CommandMenu.tsx')).toMatch(/createDoc\(\{ workspaceId: w\.workspace\._id, \.\.\.docHome \}\)/);
  expect(source('folders/FolderPage.tsx')).toMatch(/createDoc\(\{ workspaceId: w\.workspace\._id, projectId: entry\.project\._id, folderId: folder\._id \}\)/);
});

/** An editor holding `blocks`, written as BlockNote's partial blocks. */
function editorWith(blocks: unknown[]) {
  const editor = BlockNoteEditor.create({ schema: atlasDocumentSchema, initialContent: blocks as never });
  editor.mount(document.body.appendChild(document.createElement('div')));
  return editor;
}

test('Enter in the title puts the caret in a new first paragraph, so the next words never join a heading', () => {
  const editor = editorWith([
    { type: 'heading', props: { level: 2 }, content: 'Notes' },
    { type: 'heading', props: { level: 2 }, content: 'Next steps' },
  ]);
  try {
    startBody(editor);
    editor.insertInlineContent(['Use the teal mark on dark grounds.']);
    const doc = editor.document;
    expect(doc.map((b) => b.type)).toEqual(['paragraph', 'heading', 'heading']);
    expect(doc[0].content).toEqual([{ type: 'text', text: 'Use the teal mark on dark grounds.', styles: {} }]);
    expect(doc[1].content).toEqual([{ type: 'text', text: 'Notes', styles: {} }]);
  } finally {
    editor.unmount();
  }
});

test('an empty first paragraph is used as it is: Enter twice adds no second blank line', () => {
  const editor = editorWith([{ type: 'paragraph' }, { type: 'paragraph', content: 'Body' }]);
  try {
    startBody(editor);
    startBody(editor);
    expect(editor.document.map((b) => b.type)).toEqual(['paragraph', 'paragraph']);
    expect(editor.getTextCursorPosition().block.id).toBe(editor.document[0].id);
  } finally {
    editor.unmount();
  }
});

test('a page that opens with a table gets its paragraph above it, not text inside a cell', () => {
  const editor = editorWith([
    { type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Task', 'Owner'] }] } },
  ]);
  try {
    startBody(editor);
    editor.insertInlineContent(['Intro']);
    expect(editor.document.map((b) => b.type)).toEqual(['paragraph', 'table']);
    expect(editor.document[0].content).toEqual([{ type: 'text', text: 'Intro', styles: {} }]);
  } finally {
    editor.unmount();
  }
});

test('Enter in the title of a page the reader cannot edit changes nothing', () => {
  const editor = editorWith([{ type: 'heading', props: { level: 2 }, content: 'Notes' }]);
  try {
    editor.isEditable = false;
    const before = JSON.stringify(editor.document);
    startBody(editor);
    expect(JSON.stringify(editor.document)).toBe(before);
  } finally {
    editor.unmount();
  }
});

test('the title field hands Enter to startBody through the editor handle', () => {
  const page = source('docs/DocPage.tsx');
  expect(page).toMatch(/if \(editorHandle\.current\) editorHandle\.current\.startBody\(\);/);
  expect(source('docs/DocEditor.tsx')).toMatch(/startBody: \(\) => startBody\(editor\)/);
});
