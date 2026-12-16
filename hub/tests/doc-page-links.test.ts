// @vitest-environment happy-dom
// Typing [[ in a page, or a page's name after @, offers pages to link to (F37). A picked page becomes the same
// ordinary link the Page link button makes, so the core records it as a page link and Markdown keeps it.
import { BlockNoteEditor } from '@blocknote/core';
import { SuggestionMenu } from '@blocknote/core/extensions';
import { afterEach, expect, test, vi } from 'vitest';
import type { Candidate } from '../src/chat/mentionPicker';
import { atlasDocumentSchema } from '../src/docs/databaseBlock';
import {
  afterPause,
  enterForInputMethod,
  insertMention,
  mentionAndPageItems,
  mentionItems,
  NO_PAGES,
  pageItems,
  pageLink,
  pagesOf,
  type PageHit,
} from '../src/docs/mention';

const plan: PageHit = {
  id: 'doc2',
  title: 'Launch plan',
  snippet: 'Venue and budget',
  url: '/w/ws1/p/proj1/docs/doc2',
};
const bea: Candidate = { id: 'member2', name: 'Bea Lane', kind: 'human' };

afterEach(() => {
  document.body.innerHTML = '';
});

test('a picked page is a link to its full address with its title, as the Page link button writes it', () => {
  expect(pageLink(plan, 'https://os.krnl.studio')).toEqual({
    type: 'link',
    href: 'https://os.krnl.studio/w/ws1/p/proj1/docs/doc2',
    content: 'Launch plan',
  });
  expect(pageLink({ ...plan, title: '  ' }, 'https://os.krnl.studio').content).toBe('Untitled');
});

test('picking a page inserts its link and a space; picking a person still inserts a mention', () => {
  const insertInlineContent = vi.fn();
  const editor = { insertInlineContent } as unknown as Parameters<typeof insertMention>[0];
  insertMention(editor, pageItems([plan])[0]);
  insertMention(editor, { candidate: bea, group: 'People' });
  expect(insertInlineContent.mock.calls).toEqual([
    [[{ type: 'link', href: `${location.origin}/w/ws1/p/proj1/docs/doc2`, content: 'Launch plan' }, ' ']],
    [[{ type: 'mention', props: { memberId: 'member2', name: 'Bea Lane' } }, ' ']],
  ]);
});

test('@ lists people, then agents, then pages', () => {
  const agent: Candidate = { id: 'agent1', name: 'Scout', kind: 'agent' };
  expect(mentionItems([agent, bea], '', [plan]).map((i) => i.group)).toEqual(['People', 'Agents', 'Pages']);
  expect(mentionItems([agent, bea], 'bea').map((i) => i.group)).toEqual(['People']);
});

test('@ shows people at once and pages when their search answers; with nobody to show it waits for the pages', async () => {
  const search = vi.fn(async (typed: string) => ({ typed, pages: [plan] }));
  const remember = vi.fn();
  // One letter searches no pages.
  expect((await mentionAndPageItems([bea], 'b', NO_PAGES, search, remember)).map((i) => i.group)).toEqual(['People']);
  expect(search).not.toHaveBeenCalled();
  // Someone matches: they show now, and the search answer is kept for the next look.
  expect((await mentionAndPageItems([bea], 'Bea', NO_PAGES, search, remember)).map((i) => i.group)).toEqual(['People']);
  expect(remember).toHaveBeenLastCalledWith({ typed: 'Bea', pages: [plan] });
  // The next look, with the answer kept, shows the pages too and asks nothing more.
  const kept = { typed: 'Bea', pages: [plan] };
  expect((await mentionAndPageItems([bea], 'Bea', kept, search, remember)).map((i) => i.group)).toEqual([
    'People',
    'Pages',
  ]);
  expect(search).toHaveBeenCalledTimes(1);
  // Nobody matches: the menu waits for the pages rather than showing nothing.
  expect((await mentionAndPageItems([bea], 'Launch', NO_PAGES, search, remember)).map((i) => i.group)).toEqual([
    'Pages',
  ]);
  // An answer for something since typed over lists no pages here.
  const late = vi.fn(async () => ({ typed: 'Launch plan', pages: [plan] }));
  expect(await mentionAndPageItems([bea], 'Launch', NO_PAGES, late, remember)).toEqual([]);
});

test('search hits become pages: docs only, never the page being edited, at most eight', () => {
  const hit = (id: string, type = 'doc') => ({ ...plan, id, type });
  const hits = [hit('doc1'), hit('msg1', 'message'), ...Array.from({ length: 10 }, (_, i) => hit(`doc${i + 2}`))];
  const pages = pagesOf(hits, 'doc1');
  expect(pages.map((p) => p.id)).toEqual(['doc2', 'doc3', 'doc4', 'doc5', 'doc6', 'doc7', 'doc8', 'doc9']);
  expect(Object.keys(pages[0]).sort()).toEqual(['id', 'snippet', 'title', 'url']);
});

test('the server is asked once typing pauses, and an earlier call gets the later answer', async () => {
  const pauses: (() => void)[] = [];
  const wait = () => new Promise<void>((resolve) => pauses.push(resolve));
  const run = vi.fn(async (typed: string) => `pages for ${typed}`);
  const search = afterPause(run, 250, wait);
  const first = search('Lau');
  const second = search('Launch');
  pauses.forEach((resume) => resume());
  await expect(second).resolves.toBe('pages for Launch');
  await expect(first).resolves.toBe('pages for Launch');
  expect(run.mock.calls).toEqual([['Launch']]);
});

test('Enter that ends an input method word in the editor is held back from an open menu, and only then', () => {
  const editor = document.body.appendChild(document.createElement('div'));
  const word = editor.appendChild(document.createElement('span'));
  const outside = document.body.appendChild(document.createElement('input'));
  const held: boolean[] = [];
  let menuOpen = true;
  const stop = new AbortController();
  document.addEventListener('keydown', (event) => held.push(enterForInputMethod(event, editor, menuOpen)), {
    signal: stop.signal,
  });
  const press = (target: Element, init: KeyboardEventInit, keyCode?: number) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init });
    if (keyCode) Object.defineProperty(event, 'keyCode', { value: keyCode });
    target.dispatchEvent(event);
  };
  press(word, { isComposing: true });
  press(word, {}, 229);
  press(word, {});
  press(word, { key: 'a', isComposing: true });
  press(outside, { isComposing: true });
  // With no menu open, ProseMirror needs the key to know the word is done.
  menuOpen = false;
  press(word, {}, 229);
  stop.abort();
  expect(held).toEqual([true, true, false, false, false, false]);
});

test('in the editor, [[ opens the page menu and a picked page replaces what was typed with its link', () => {
  const editor = BlockNoteEditor.create({ schema: atlasDocumentSchema });
  editor.mount(document.body.appendChild(document.createElement('div')));
  try {
    const menus = editor.getExtension(SuggestionMenu)!;
    menus.addSuggestionMenu({ triggerCharacter: '[[' });
    const view = editor.prosemirrorView!;
    const type = (text: string) => {
      for (const ch of text) {
        const at = view.state.selection.from;
        const handled = view.someProp('handleTextInput', (f) =>
          f(view, at, at, ch, () => view.state.tr.insertText(ch, at)),
        );
        if (!handled) view.dispatch(view.state.tr.insertText(ch, at));
      }
    };
    editor.setTextCursorPosition(editor.document[0], 'start');
    type('See [[Lau');
    expect(menus.store.state).toMatchObject({ triggerCharacter: '[[', show: true, query: 'Lau' });
    // What the menu does on a pick: close, take away "[[Lau", then insert.
    menus.closeMenu();
    menus.clearQuery();
    insertMention(editor, pageItems([plan])[0]);
    const content = editor.document[0].content as unknown[];
    expect(content).toEqual([
      { type: 'text', text: 'See ', styles: {} },
      {
        type: 'link',
        href: `${location.origin}/w/ws1/p/proj1/docs/doc2`,
        content: [{ type: 'text', text: 'Launch plan', styles: {} }],
      },
      { type: 'text', text: ' ', styles: {} },
    ]);
  } finally {
    editor.unmount();
  }
});
