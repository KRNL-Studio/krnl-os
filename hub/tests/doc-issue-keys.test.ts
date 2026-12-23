// @vitest-environment happy-dom
// Issue keys typed in a page show as links to the issue, through the same `issues:keys` answer as chat (F24). The
// page itself keeps the plain text, so saving, export and import are untouched.
import { BlockNoteEditor } from '@blocknote/core';
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { afterEach, expect, test, vi } from 'vitest';
import { ConvexProvider, type ConvexReactClient } from '../src/backend/react';
import type { IssueRef } from '../src/chat/issueKeys';
import { atlasDocumentSchema } from '../src/docs/databaseBlock';
import {
  IssueKeyLinks,
  issueKeysPlugin,
  issueLabel,
  KEYS_PAUSE_MS,
  keysInDoc,
  linkAtCursor,
  openable,
  setKnownIssues,
  useIssueKeyLinks,
  type OpenLink,
} from '../src/docs/issueKeyLinks';
import { isMac } from '../src/lib/keys';

// The parts of BlockNote's schema that matter here: text blocks, a code block, and the link and code marks.
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*', toDOM: () => ['p', 0] },
    codeBlock: { group: 'block', content: 'text*', code: true, marks: '', toDOM: () => ['pre', 0] },
    text: { group: 'inline' },
  },
  marks: {
    link: { attrs: { href: {} }, toDOM: (m) => ['a', { href: m.attrs.href as string }, 0] },
    code: { toDOM: () => ['code', 0] },
  },
});

const LAU1: IssueRef = {
  key: 'LAU-1',
  current: 'LAU-1',
  issueId: 'issue1',
  projectId: 'proj1',
  title: 'Book the venue',
  status: 'todo',
};
const known = new Map([['LAU-1', LAU1]]);
const HREF = '/w/ws1/p/proj1/issues/issue1';

const p = (...parts: (string | ReturnType<Schema['text']>)[]) =>
  schema.node(
    'paragraph',
    null,
    parts.map((x) => (typeof x === 'string' ? schema.text(x) : x)),
  );

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.innerHTML = '';
});

function editor(blocks = [p('Venue is LAU-1, budget is LAU-2.')]) {
  const open = vi.fn<OpenLink>();
  const doc = schema.node('doc', null, blocks);
  const place = document.body.appendChild(document.createElement('div'));
  view = new EditorView(place, { state: EditorState.create({ doc, plugins: [issueKeysPlugin(open)] }) });
  return { view, open, links: () => [...view!.dom.querySelectorAll<HTMLAnchorElement>('a[data-issue-key]')] };
}

test('a key that names an issue the reader may see becomes a link once the core answers', () => {
  const { view, links } = editor();
  expect(links()).toEqual([]);
  const before = view.state.doc.toJSON();
  setKnownIssues(view, 'ws1', known);
  expect(links().map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['LAU-1', HREF]]);
  expect(links()[0].getAttribute('aria-label')).toBe('LAU-1: Book the venue (To do)');
  // LAU-2 names nothing this reader may see, so it stays text. The page itself is unchanged.
  expect(view.dom.textContent).toBe('Venue is LAU-1, budget is LAU-2.');
  expect(view.state.doc.toJSON()).toEqual(before);
});

test('keys in code and in links stay as they are', () => {
  const { view, links } = editor([
    p(
      'See ',
      schema.text('LAU-1', [schema.mark('code')]),
      ' and ',
      schema.text('LAU-1', [schema.mark('link', { href: 'https://example.com' })]),
    ),
    schema.node('codeBlock', null, [schema.text('LAU-1')]),
  ]);
  setKnownIssues(view, 'ws1', known);
  expect(links()).toEqual([]);
});

test('a key typed later becomes a link as it is typed, and stops being one when it is changed', () => {
  const { view, links } = editor([p('Nothing yet')]);
  setKnownIssues(view, 'ws1', known);
  view.dispatch(view.state.tr.insertText(' LAU-1', view.state.doc.content.size - 1));
  expect(links().map((a) => a.textContent)).toEqual(['LAU-1']);
  view.dispatch(view.state.tr.insertText('2', view.state.doc.content.size - 1));
  expect(links()).toEqual([]);
});

test('the keys a page asks about are its distinct keys outside code and links, sorted', () => {
  const doc = schema.node('doc', null, [
    p('LAU-2 then LAU-1 and LAU-2 again'),
    p(schema.text('APO-1', [schema.mark('code')])),
    schema.node('codeBlock', null, [schema.text('APO-2')]),
  ]);
  expect(keysInDoc(doc)).toEqual(['LAU-1', 'LAU-2']);
  const many = schema.node(
    'doc',
    null,
    Array.from({ length: 60 }, (_, i) => p(`K-${i + 1}`)),
  );
  expect(keysInDoc(many)).toHaveLength(50);
});

test('a click on a key opens the issue, in a new tab with the modifier held', () => {
  const { view, open, links } = editor();
  setKnownIssues(view, 'ws1', known);
  const click = (init: MouseEventInit) => {
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
    links()[0].dispatchEvent(event);
    return event;
  };
  expect(click({}).defaultPrevented).toBe(true);
  click({ metaKey: true });
  click({ shiftKey: true });
  expect(open.mock.calls).toEqual([
    [HREF, false],
    [HREF, true],
  ]);
});

test('with the keyboard, ⌘Enter (Ctrl+Enter elsewhere) on a key opens it; Enter alone and Enter mid-word do not', () => {
  const { view, open } = editor();
  setKnownIssues(view, 'ws1', known);
  const at = (pos: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  const key = ({ keyCode, ...init }: KeyboardEventInit & { keyCode?: number }) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
    // Safari's Enter that ends an input method's word: key code 229, not marked as composing.
    if (keyCode) Object.defineProperty(event, 'keyCode', { value: keyCode });
    return view.someProp('handleKeyDown', (f) => f(view, event)) ?? false;
  };
  const mod = isMac ? { metaKey: true } : { ctrlKey: true };
  at(1);
  expect(key(mod)).toBe(false);
  // "Venue is " is 9 characters: the key runs from 10 to 15, and the caret right after it counts too.
  at(15);
  expect(key({})).toBe(false);
  expect(key({ ...mod, isComposing: true })).toBe(false);
  expect(key({ ...mod, keyCode: 229 })).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(key(mod)).toBe(true);
  at(12);
  expect(key(mod)).toBe(true);
  expect(open.mock.calls).toEqual([
    [HREF, false],
    [HREF, false],
  ]);
});

test('with no keys known, or none in the page, nothing is drawn', () => {
  const { view, links } = editor();
  setKnownIssues(view, 'ws1', new Map());
  expect(links()).toEqual([]);
});

test('⌘Enter also opens a page link at the cursor', () => {
  const page = 'https://os.krnl.studio/w/ws1/p/proj1/docs/doc2';
  const { view, open } = editor([
    p('See ', schema.text('Launch plan', [schema.mark('link', { href: page })]), ' soon'),
  ]);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 8)));
  expect(linkAtCursor(view.state)).toBe(page);
  const mod = isMac ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...mod });
  expect(view.someProp('handleKeyDown', (f) => f(view, event))).toBe(true);
  expect(open.mock.calls).toEqual([[page, false]]);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
  expect(linkAtCursor(view.state)).toBeUndefined();
});

test('⌘Enter acts where the page shows the cursor, even before the editor has caught up with the arrow keys', () => {
  const page = 'https://os.krnl.studio/w/ws1/p/proj1/docs/doc2';
  const { view, open } = editor([
    p('See ', schema.text('Launch plan', [schema.mark('link', { href: page })]), ' soon'),
  ]);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2)));
  const text = view.dom.querySelector('a')!.firstChild!;
  document.getSelection()!.collapse(text, 3);
  const mod = isMac ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...mod });
  expect(view.someProp('handleKeyDown', (f) => f(view, event))).toBe(true);
  expect(open.mock.calls).toEqual([[page, false]]);
});

test('only web addresses are opened, never a script', () => {
  expect(openable('/w/ws1/p/proj1/issues/issue1', 'https://os.krnl.studio')?.href).toBe(
    'https://os.krnl.studio/w/ws1/p/proj1/issues/issue1',
  );
  expect(openable('https://example.com/a')?.href).toBe('https://example.com/a');
  expect(openable('javascript:alert(1)')).toBeNull();
  expect(openable('data:text/html,hi')).toBeNull();
});

test('a key whose project key changed says what it is called now', () => {
  expect(issueLabel({ ...LAU1, key: 'OLD-1', current: 'LAU-1' })).toBe('OLD-1, now LAU-1: Book the venue (To do)');
});

test('a key that becomes a link, or code, stops being an issue link; a block turned into code too', () => {
  const { view, links } = editor([p('Venue is LAU-1.'), p('Budget is LAU-1.')]);
  setKnownIssues(view, 'ws1', known);
  expect(links()).toHaveLength(2);
  view.dispatch(view.state.tr.addMark(10, 15, schema.mark('link', { href: 'https://example.com' })));
  expect(links()).toHaveLength(1);
  view.dispatch(view.state.tr.removeMark(10, 15, schema.marks.link));
  expect(links()).toHaveLength(2);
  view.dispatch(view.state.tr.addMark(10, 15, schema.mark('code')));
  expect(links()).toHaveLength(1);
  view.dispatch(view.state.tr.setBlockType(18, 18, schema.nodes.codeBlock));
  expect(links()).toHaveLength(0);
});

/* ---- the hook, on a real BlockNote editor, with `issues:keys` answered by a stand-in for the core */

const LAU2: IssueRef = { ...LAU1, key: 'LAU-2', current: 'LAU-2', issueId: 'issue2', title: 'Set the budget' };
const answers = new Map<string, IssueRef[]>();
const listeners = new Set<() => void>();
const asked: string[][] = [];
const core = {
  subscribe: (_name: string, _args: unknown, changed: () => void) => {
    listeners.add(changed);
    return () => listeners.delete(changed);
  },
  current: (name: string, args: { keys: string[] }) => {
    if (name !== 'issues:keys') throw new Error(`unexpected ${name}`);
    if (!asked.some((k) => k.join() === args.keys.join())) asked.push(args.keys);
    const value = answers.get(args.keys.join(' '));
    return value ? { value, error: null, loaded: true } : { value: undefined, error: null, loaded: false };
  },
} as unknown as ConvexReactClient;

let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  answers.clear();
  listeners.clear();
  asked.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function page(text: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const doc = BlockNoteEditor.create({ schema: atlasDocumentSchema, extensions: [IssueKeyLinks()] });
  doc.mount(document.body.appendChild(document.createElement('div')));
  doc.insertInlineContent([text]);
  const at = { path: '' };
  const Where = () => {
    at.path = useLocation().pathname;
    return null;
  };
  const Probe = () => {
    useIssueKeyLinks(doc, 'ws1');
    return null;
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() =>
    root!.render(
      h(
        MemoryRouter,
        { initialEntries: ['/w/ws1/p/proj1/docs/doc1'] },
        h(ConvexProvider, { client: core }, h(Probe), h(Routes, null, h(Route, { path: '*', element: h(Where) }))),
      ),
    ),
  );
  const links = () =>
    [...doc.domElement!.querySelectorAll<HTMLAnchorElement>('a[data-issue-key]')].map((a) => a.textContent);
  const answer = (keys: string[], rows: IssueRef[]) => {
    answers.set(keys.join(' '), rows);
    act(() => listeners.forEach((l) => l()));
  };
  return { doc, links, answer, at };
}

test('in the editor, the page asks the core about its keys and draws links without changing what it holds', () => {
  const { doc, links, answer, at } = page('Venue is LAU-1.');
  const saved = JSON.stringify(doc.document);
  expect(asked).toEqual([['LAU-1']]);
  expect(links()).toEqual([]);
  answer(['LAU-1'], [LAU1]);
  expect(links()).toEqual(['LAU-1']);
  expect(JSON.stringify(doc.document)).toBe(saved);
  act(() =>
    doc
      .domElement!.querySelector('a[data-issue-key]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0 })),
  );
  expect(at.path).toBe(HREF);
  doc.unmount();
});

test('a key being typed asks the core once typing rests, and the links drawn stay while it answers', () => {
  const { doc, links, answer } = page('Venue is LAU-1.');
  answer(['LAU-1'], [LAU1]);
  // The pause before the keys are read again is counted on a pinned clock.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  act(() => doc.insertInlineContent([' Budget is LAU-2.']));
  act(() => vi.advanceTimersByTime(KEYS_PAUSE_MS - 1));
  expect(asked).toEqual([['LAU-1']]);
  act(() => vi.advanceTimersByTime(1));
  expect(asked).toEqual([['LAU-1'], ['LAU-1', 'LAU-2']]);
  expect(links()).toEqual(['LAU-1']);
  answer(['LAU-1', 'LAU-2'], [LAU1, LAU2]);
  expect(links()).toEqual(['LAU-1', 'LAU-2']);
  doc.unmount();
});

test('the links survive the editor mounting again, as it does when a page turns read-only', () => {
  const { doc, links, answer } = page('Venue is LAU-1.');
  answer(['LAU-1'], [LAU1]);
  act(() => {
    doc.unmount();
    doc.mount(document.body.appendChild(document.createElement('div')));
  });
  expect(links()).toEqual(['LAU-1']);
  doc.unmount();
});
