// @vitest-environment happy-dom
// The headings in a page's margin mark the one in view. They once went on measuring every heading on every scroll in
// the app after they were hidden, and with fewer than two left, the last marked one stayed marked.
import { act, createElement as h } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { DocToc, useCurrentHeading } from '../src/docs/DocContextRail';
import { outlineOf } from '../src/docs/DocEditor';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const items = [
  { id: 'a', level: 1, text: 'One' },
  { id: 'b', level: 1, text: 'Two' },
  { id: 'c', level: 2, text: 'Three' },
];
const scrollListeners = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.filter((c: unknown[]) => c[0] === 'scroll').length;

describe('the margin headings', () => {
  test('they follow the scroll while they show, and stop with them', async () => {
    const [on, off] = [vi.spyOn(document, 'addEventListener'), vi.spyOn(document, 'removeEventListener')];
    await act(async () => root.render(h(DocToc, { items, onJump: () => {} })));
    expect([scrollListeners(on), scrollListeners(off)]).toEqual([1, 0]);
    await act(async () => root.render(null));
    expect(scrollListeners(off)).toBe(1);
  });

  test('with fewer than two headings left, none stays marked', async () => {
    let seen: string | undefined = 'unset';
    function Probe({ list }: { list: typeof items }) {
      seen = useCurrentHeading(list);
      return null;
    }
    await act(async () => root.render(h(Probe, { list: items })));
    await act(async () => await new Promise((r) => requestAnimationFrame(() => r(null))));
    expect(seen).toBe('a');
    await act(async () => root.render(h(Probe, { list: items.slice(0, 1) })));
    expect(seen).toBeUndefined();
  });
});

describe('what the outline is read from', () => {
  const block = { attrs: { id: { default: '' } } };
  const schema = new Schema({
    nodes: {
      doc: { content: 'container+' },
      container: { content: '(heading | paragraph) container*', ...block },
      heading: { content: 'text*', attrs: { level: { default: 1 } } },
      paragraph: { content: 'text*' },
      text: {},
    },
  });
  const line = (kind: string, id: string, words: string, attrs = {}, ...inside: ReturnType<typeof schema.node>[]) =>
    schema.node('container', { id }, [schema.node(kind, attrs, words ? schema.text(words) : undefined), ...inside]);
  const doc = schema.node('doc', null, [
    line('heading', 'a', 'The hall'),
    line('paragraph', 'b', 'Booked from four.', {}, line('heading', 'c', ' Who has the key ', { level: 2 })),
    line('heading', 'd', ''),
  ]);

  test('every heading with words in it, also one inside another block', () => {
    expect(outlineOf(doc).items).toEqual([
      { id: 'a', level: 1, text: 'The hall' },
      { id: 'c', level: 2, text: 'Who has the key' },
    ]);
  });

  test('typing under a heading leaves the headings the same, so nothing is drawn again', () => {
    const state = EditorState.create({ doc });
    let end = 0;
    doc.descendants((node, at) => { if (node.isText && node.text!.startsWith('Booked')) end = at + node.nodeSize; });
    const after = state.tr.insertText(' Ask Tom.', end).doc;
    expect(after.textContent).toContain('Booked from four. Ask Tom.');
    const [was, is] = [outlineOf(doc).headings, outlineOf(after).headings];
    expect(is.every((node, i) => node === was[i])).toBe(true);
  });
});
