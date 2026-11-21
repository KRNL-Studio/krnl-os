// @vitest-environment happy-dom
import { Fragment, Schema, Slice } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { expect, test, vi } from 'vitest';
import { filePaste } from '../src/docs/filePaste';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
    image: { inline: true, group: 'inline', attrs: { url: {} }, toDOM: () => ['img'] },
  },
  marks: { link: { attrs: { href: {} }, toDOM: () => ['a', 0] } },
});
const source = 'atlas://file/source';
const image = schema.node('image', { url: source });
const link = schema.text('link', [schema.mark('link', { href: source })]);
const slice = new Slice(Fragment.fromArray([image, link]), 0, 0);
const fileId = (url: string) => /^atlas:\/\/file\/(.+)$/.exec(url)?.[1];

function editor(copy: (ids: string[]) => Promise<string[]>, report: (error: unknown) => void) {
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('Before after')])]);
  const view = new EditorView(null, {
    state: EditorState.create({ doc, selection: TextSelection.create(doc, 8), plugins: [filePaste(fileId, copy, report)] }),
  });
  const paste = (pasted: Slice) => view.someProp('handlePaste', (fn) => fn(view, new ClipboardEvent('paste'), pasted));
  return { view, paste };
}

test('pasting rewrites images and links to one destination copy at the mapped insertion point', async () => {
  const { promise, resolve } = Promise.withResolvers<string[]>();
  const copy = vi.fn(() => promise);
  const report = vi.fn();
  const { view, paste } = editor(copy, report);
  try {
    expect(paste(new Slice(Fragment.from(schema.text('plain')), 0, 0))).toBeUndefined();
    expect(paste(slice)).toBe(true);
    expect(view.state.doc.textContent).toBe('Before after');
    const typed = view.state.tr.insertText('Start: ', 1, 1);
    view.dispatch(typed.setSelection(TextSelection.create(typed.doc, 1)));
    resolve(['destination']);
    await vi.waitFor(() => expect(view.state.doc.textContent).toBe('Start: Before linkafter'));
    const paragraph = view.state.doc.firstChild!;
    expect(paragraph.child(1).attrs.url).toBe('atlas://file/destination');
    expect(paragraph.child(2).marks[0].attrs.href).toBe('atlas://file/destination');
    expect(view.state.selection.from).toBe(1);
    expect(copy).toHaveBeenCalledExactlyOnceWith(['source']);
    expect(report).not.toHaveBeenCalled();
  } finally {
    view.destroy();
  }
});

test('a refused copy leaves the original file URL out of the saved document', async () => {
  const error = new Error('No access to that file');
  const report = vi.fn();
  const { view, paste } = editor(() => Promise.reject(error), report);
  try {
    expect(paste(slice)).toBe(true);
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(error));
    expect(view.state.doc.textContent).toBe('Before after');
    expect(view.state.doc.firstChild!.childCount).toBe(1);
  } finally {
    view.destroy();
  }
});

test('a multi-image paste sends one request, and a refused batch inserts nothing', async () => {
  const error = new Error('Document has too many attachments');
  const copy = vi.fn(() => Promise.reject(error));
  const report = vi.fn();
  const { view, paste } = editor(copy, report);
  const second = schema.node('image', { url: 'atlas://file/second' });
  try {
    expect(paste(new Slice(Fragment.fromArray([image, link, second]), 0, 0))).toBe(true);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(error));
    expect(copy).toHaveBeenCalledExactlyOnceWith(['source', 'second']);
    expect(view.state.doc.textContent).toBe('Before after');
  } finally {
    view.destroy();
  }
});
