// @vitest-environment happy-dom
// A new page is blank whichever way it is made, and Enter in its title starts the body (F10). Before, Knowledge's
// "Page" and N made a page holding the Note template's two headings. Then Enter in the title added an empty
// paragraph to any page that did not open with one, so renaming an approved page and pressing Enter made it a draft
// and saved a revision nobody typed. Now Enter only moves the caret.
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
function editorWith(blocks: unknown[] | undefined) {
  const editor = BlockNoteEditor.create({ schema: atlasDocumentSchema, initialContent: blocks as never });
  editor.mount(document.body.appendChild(document.createElement('div')));
  return editor;
}

/** Enter in the title: whether the page stayed as it was, how many changes were made, and where the caret went. */
function enter(editor: ReturnType<typeof editorWith>) {
  const before = JSON.stringify(editor.document);
  let changes = 0;
  const stop = editor.onChange(() => changes++);
  startBody(editor);
  stop();
  return { unchanged: JSON.stringify(editor.document) === before, changes, caret: editor.getTextCursorPosition().block.id };
}

test('Enter in the title of a page that opens with text writes nothing: the caret goes to the start of that text', () => {
  // An approved page renamed and left with Enter: nothing in its body changes, so nothing is saved and it stays approved.
  const editor = editorWith([
    { type: 'paragraph', content: 'First line of the page.' },
    { type: 'heading', props: { level: 2 }, content: 'Notes' },
  ]);
  try {
    const { unchanged, changes, caret } = enter(editor);
    expect(unchanged).toBe(true);
    expect(changes).toBe(0);
    expect(caret).toBe(editor.document[0].id);
    // What is typed next starts the first line.
    editor.insertInlineContent(['Read this. ']);
    expect(editor.document[0].content).toEqual([{ type: 'text', text: 'Read this. First line of the page.', styles: {} }]);
    expect(editor.document).toHaveLength(2);
  } finally {
    editor.unmount();
  }
});

test('a page that opens with a heading, a list or a table: the caret goes to its start and nothing is added', () => {
  const pages = [
    [{ type: 'heading', props: { level: 2 }, content: 'Notes' }, { type: 'paragraph', content: 'Body' }],
    [{ type: 'bulletListItem', content: 'One' }],
    [{ type: 'table', content: { type: 'tableContent', rows: [{ cells: ['Task', 'Owner'] }] } }],
  ];
  for (const blocks of pages) {
    const editor = editorWith(blocks);
    try {
      const { unchanged, changes, caret } = enter(editor);
      expect(unchanged).toBe(true);
      expect(changes).toBe(0);
      expect(caret).toBe(editor.document[0].id);
    } finally {
      editor.unmount();
    }
  }
});

test('a block with no text of its own is passed over: the caret goes to the first block that takes text', () => {
  const editor = editorWith([
    { type: 'image', props: { url: 'https://example.com/banner.png' } },
    { type: 'paragraph', content: 'Caption below' },
  ]);
  try {
    const { unchanged, changes, caret } = enter(editor);
    expect(unchanged).toBe(true);
    expect(changes).toBe(0);
    expect(caret).toBe(editor.document[1].id);
  } finally {
    editor.unmount();
  }
});

test('a new page is one empty paragraph, and Enter twice still adds nothing', () => {
  // No content given: BlockNote starts a page with one empty paragraph, as a new page has.
  const editor = editorWith(undefined);
  try {
    expect(editor.document.map((b) => b.type)).toEqual(['paragraph']);
    expect(enter(editor)).toMatchObject({ unchanged: true, changes: 0, caret: editor.document[0].id });
    expect(enter(editor)).toMatchObject({ unchanged: true, changes: 0 });
  } finally {
    editor.unmount();
  }
});

test('Enter in the title of a page the reader cannot edit changes nothing', () => {
  const editor = editorWith([{ type: 'heading', props: { level: 2 }, content: 'Notes' }]);
  try {
    editor.isEditable = false;
    expect(enter(editor)).toMatchObject({ unchanged: true, changes: 0 });
  } finally {
    editor.unmount();
  }
});

test('the title field hands Enter to startBody through the editor handle', () => {
  expect(source('docs/DocPage.tsx')).toContain('editorHandle.current.startBody()');
  expect(source('docs/DocEditor.tsx')).toContain('startBody(editor)');
});

test('Enter while the editor loads waits for this page and respects a later change of focus', () => {
  const page = source('docs/DocPage.tsx');
  expect(source('docs/DocEditor.tsx')).toMatch(/<BlockNoteRender[\s\S]*?<EditorReady[\s\S]*?<\/Suspense>/);
  expect(page).not.toContain("document.querySelector<HTMLElement>('.bn-editor')");
  expect(page).toContain('else startWhenReady.current = true');
  expect(page).toMatch(/if \(startWhenReady\.current\)[\s\S]*startWhenReady\.current = false;[\s\S]*document.activeElement === titleRef.current\) handle.startBody\(\)/);
});
