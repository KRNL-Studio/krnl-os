// @vitest-environment happy-dom
// Someone else's words arriving in an open page: their name stands at the right place, and nothing the reader has
// (caret, selection, unsent typing, undo) is lost.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { history, undo } from '@tiptap/pm/history';
import { ReplaceStep, type Step } from '@tiptap/pm/transform';
import { collab, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { CARET_MS, caretsPlugin, clientIdFor, placeLabels, signEdits, writerCarets, writerOf, type Arrival, type Writer } from '../src/docs/carets';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});
const page = (...lines: string[]) =>
  schema.node('doc', null, lines.map((line) => schema.node('paragraph', null, line ? schema.text(line) : undefined)));

const AI = 'agent:mem_ai:Claude';
const label = (writer: Writer) => (writer.member === 'mem_gone' ? undefined : writer.app ?? 'Priya');

let views: EditorView[] = [];
/** Two people on one page. `theirs` types and hands over its steps, as the sync does. */
function open(...lines: string[]) {
  const doc = page(...lines);
  const sent: { step: Step; clientId: string }[] = [];
  const ask = vi.fn(async (version: number, count: number) => sent.slice(version, version + count).map((s) => s.clientId));
  const carets = writerCarets(ask);
  carets.setLabel(label);
  const plugins = (carets.extension() as unknown as { prosemirrorPlugins: never[] }).prosemirrorPlugins;
  const view = new EditorView(document.body.appendChild(document.createElement('div')), {
    state: EditorState.create({ doc, plugins: [history(), collab({ version: 0, clientID: 'me' }), ...plugins] }),
  });
  views.push(view);
  /** Someone else's edit, made on the page as the server has it. */
  let server = doc;
  const arrive = (clientId: string, make: (d: typeof doc) => ReplaceStep) => {
    const step = make(server);
    server = step.apply(server).doc!;
    sent.push({ step, clientId });
    view.dispatch(receiveTransaction(view.state, [step], [clientId], { mapSelectionBackward: true }));
  };
  const names = () => [...view.dom.querySelectorAll('.doc-caret')].map((el) => el.textContent!);
  const tinted = () => [...view.dom.querySelectorAll('.doc-written')].map((el) => el.textContent).join('');
  return { view, carets, ask, arrive, names, tinted };
}
/** Puts `text` at the end of line `line` of the page. */
const write = (line: number, text: string) => (doc: ReturnType<typeof page>) => {
  let at = 0;
  for (let i = 0; i <= line; i++) at += doc.child(i).nodeSize;
  return new ReplaceStep(at - 1, at - 1, page(text).slice(1, 1 + text.length));
};
const settled = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  views.forEach((view) => view.destroy());
  views = [];
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('who an edit is from', () => {
  it('reads a person, an AI and the app it came through', () => {
    expect(writerOf('person:mem_1:x9')).toEqual({ member: 'mem_1', agent: false });
    expect(writerOf('agent:mem_1')).toEqual({ member: 'mem_1', agent: true });
    expect(writerOf('agent:mem_1:Claude: Desktop')).toEqual({ member: 'mem_1', agent: true, app: 'Claude: Desktop' });
  });

  it('never guesses one from an id that does not say', () => {
    for (const id of ['', '123', 0.42, undefined, 'robot:mem_1', 'agent:']) expect(writerOf(id)).toBeNull();
  });

  it("signs this page's own edits, one id for each tab", () => {
    expect(writerOf(clientIdFor('mem_1'))).toEqual({ member: 'mem_1', agent: false });
    expect(clientIdFor('mem_1')).not.toBe(clientIdFor('mem_1'));
    const state = EditorState.create({ doc: page('One'), plugins: [collab({ clientID: 'random' })] });
    signEdits(state, 'person:mem_1:tab');
    expect(sendableSteps(state.apply(state.tr.insertText('!', 4)))!.clientID).toBe('person:mem_1:tab');
  });
});

describe("an AI's words arriving", () => {
  it('stands its name at the end of what it wrote, and tints the new words', async () => {
    const p = open('One', 'Two');
    p.arrive(AI, write(1, ' more'));
    await settled();
    expect(p.names()).toEqual(['Claude']);
    expect(p.tinted()).toBe(' more');
    expect(p.view.dom.children[1].querySelector('.doc-caret')).not.toBeNull();
    expect(p.carets.writing).toEqual(['Claude']);
  });

  it('keeps one caret a writer, where they wrote last, and says who is writing once', async () => {
    const p = open('One', 'Two');
    const told = vi.fn();
    p.carets.subscribe(told);
    p.arrive(AI, write(0, ' a'));
    await settled();
    p.arrive(AI, write(1, ' b'));
    await settled();
    expect(p.names()).toEqual(['Claude']);
    expect(p.view.dom.children[1].querySelector('.doc-caret')).not.toBeNull();
    expect(p.tinted()).toBe(' a b');
    expect(told).toHaveBeenCalledOnce();
  });

  it('goes once they have been quiet, and not before', async () => {
    const p = open('One');
    p.arrive(AI, write(0, ' a'));
    await settled();
    await vi.advanceTimersByTimeAsync(CARET_MS - 1);
    p.arrive(AI, write(0, ' b'));
    await settled();
    await vi.advanceTimersByTimeAsync(CARET_MS - 1);
    expect(p.names()).toEqual(['Claude']);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.names()).toEqual([]);
    expect(p.tinted()).toBe('');
    expect(p.carets.writing).toEqual([]);
    expect(p.view.state.doc.textContent).toBe('One a b');
  });

  it("does not tint a person's words, nor name someone nobody here may name", async () => {
    const p = open('One', 'Two');
    p.arrive('person:mem_2:tab', write(0, ' a'));
    p.arrive('person:mem_gone:tab', write(1, ' b'));
    p.arrive('12345', write(1, ' c'));
    await settled();
    expect(p.names()).toEqual(['Priya']);
    expect(p.tinted()).toBe('');
  });

  it('asks only about the edits that just landed', async () => {
    const p = open('One');
    p.arrive(AI, write(0, ' a'));
    p.arrive('person:mem_2:tab', write(0, ' b'));
    await settled();
    expect(p.ask.mock.calls).toEqual([[0, 1], [1, 1]]);
    expect(p.names().sort()).toEqual(['Claude', 'Priya']);
  });

  it('puts the name where the words are now, when the page moved while the answer was on its way', async () => {
    const p = open('One', 'Two');
    p.arrive(AI, write(1, ' more'));
    p.view.dispatch(p.view.state.tr.insertText('Before. ', 1));
    await settled();
    expect(p.tinted()).toBe(' more');
    expect(p.view.dom.children[1].querySelector('.doc-caret')).not.toBeNull();
  });
});

describe('what the reader has', () => {
  const caretAt = (view: EditorView, at: number, to = at) =>
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at, to)));

  it('keeps the caret, the selection and typing that was not sent yet', async () => {
    const p = open('One', 'Two');
    p.view.dispatch(p.view.state.tr.insertText(' mine', 4));
    caretAt(p.view, 5, 9); // "mine"
    p.arrive(AI, write(0, ' theirs'));
    p.arrive(AI, write(1, '!'));
    await settled();
    expect(p.view.state.doc.textContent).toContain(' mine');
    expect(p.view.state.doc.textContent).toContain(' theirs');
    const { from, to } = p.view.state.selection;
    expect(p.view.state.doc.textBetween(from, to)).toBe('mine');
    expect(sendableSteps(p.view.state)?.steps).toHaveLength(1);
    // The reader's own words are not said to be the AI's.
    expect(p.tinted()).not.toContain('mine');
  });

  it("undo takes back the reader's own words and leaves the AI's", async () => {
    const p = open('One', 'Two');
    p.view.dispatch(p.view.state.tr.insertText(' mine', 4));
    p.arrive(AI, write(1, ' theirs'));
    await settled();
    undo(p.view.state, p.view.dispatch);
    expect(p.view.state.doc.toString()).toBe(page('One', 'Two theirs').toString());
    expect(undo(p.view.state)).toBe(false);
  });

  it('waits for an input method to finish its word before it draws', async () => {
    const p = open('One');
    const composing = vi.spyOn(p.view, 'composing', 'get').mockReturnValue(true);
    p.arrive(AI, write(0, ' a'));
    await settled();
    expect(p.names()).toEqual([]);
    composing.mockReturnValue(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(p.names()).toEqual(['Claude']);
  });
});

describe("a caret's name stays in sight", () => {
  async function placed(left: number, line: string) {
    const p = open(line, 'Two');
    p.arrive(AI, write(0, ' end'));
    await settled();
    const caret = p.view.dom.querySelector<HTMLElement>('.doc-caret')!;
    vi.spyOn(p.view.dom, 'getBoundingClientRect').mockReturnValue({ right: 390 } as DOMRect);
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(caret, 'getBoundingClientRect').mockReturnValue({ left } as DOMRect);
    vi.spyOn(caret.lastElementChild as HTMLElement, 'offsetWidth', 'get').mockReturnValue(70);
    placeLabels(p.view);
    return caret;
  }

  it('hangs to the right with room, and flips near the edge of a phone', async () => {
    expect((await placed(200, 'One')).hasAttribute('data-flip')).toBe(false);
    expect((await placed(330, 'One')).hasAttribute('data-flip')).toBe(true);
  });

  it('stands over the line when words follow it', async () => {
    const caret = await placed(100, 'One');
    expect(caret.hasAttribute('data-inside')).toBe(false);
    const p = open('One two');
    p.arrive(AI, () => new ReplaceStep(4, 4, page(' and').slice(1, 5)));
    await settled();
    placeLabels(p.view);
    expect(p.view.dom.querySelector('.doc-caret')!.hasAttribute('data-inside')).toBe(true);
  });
});

it("this page's own edits coming back are nobody else's", () => {
  const landed = vi.fn<(view: EditorView, arrival: Arrival) => void>();
  const view = new EditorView(null, {
    state: EditorState.create({ doc: page('One'), plugins: [collab({ version: 0, clientID: 'me' }), caretsPlugin(landed)] }),
  });
  views.push(view);
  view.dispatch(view.state.tr.insertText('!', 4));
  const mine = sendableSteps(view.state)!;
  view.dispatch(receiveTransaction(view.state, mine.steps, mine.steps.map(() => 'me')));
  expect(landed).not.toHaveBeenCalled();
});
