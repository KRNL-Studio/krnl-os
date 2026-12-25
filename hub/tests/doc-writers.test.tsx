// @vitest-environment happy-dom
// Who wrote the words that just arrived is already in the answer that brought them. These run the page's real sync,
// its real client and the carets' own hook, and count what the core is asked.
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Editor, Extension, Node } from '@tiptap/core';
import { syncExtension } from '@convex-dev/prosemirror-sync/tiptap';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConvexReactClient } from '../src/backend/client';
import { signEdits, usePageCarets } from '../src/docs/carets';
import { api } from '../shared/api';

const nodes = [
  Node.create({ name: 'doc', topNode: true, content: 'paragraph+' }),
  Node.create({ name: 'paragraph', content: 'text*', renderHTML: () => ['p', 0], parseHTML: () => [{ tag: 'p' }] }),
  Node.create({ name: 'text' }),
];
const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] };
const ME = 'person:me:tab';

/** The core: each page's steps, and what it was asked. */
let pages: Record<string, { step: string; by: string }[]>;
let asked: string[];
/** The next save is taken, but the page is told that it failed. */
let loseNext: boolean;
let client: ConvexReactClient;
let root: Root;

type Call = { path: string; args: { id: string; version: number; steps: string[]; clientId: string } };
function answer({ path, args }: Call) {
  const name = path.replace('prosemirror:', '');
  asked.push(name);
  const log = pages[args.id];
  const since = () => {
    const after = log.slice(args.version - 1);
    return { steps: after.map((s) => s.step), clientIds: after.map((s) => s.by) };
  };
  const deps = [{ topic: 'pages', tables: ['docUpdates'] }];
  if (name === 'latestVersion') return { value: log.length + 1, deps };
  if (name === 'getSteps') return { value: { ...since(), version: log.length + 1 }, deps };
  if (args.version <= log.length) return { value: { status: 'needs-rebase', ...since() }, writes: [] };
  log.push(...args.steps.map((step) => ({ step, by: args.clientId })));
  if (loseNext) {
    loseNext = false;
    return { status: 'error', errorMessage: 'lost' };
  }
  return { value: { status: 'synced' }, writes: deps };
}

/** Somebody else puts `text` at `at`. Every open page hears of it, as over the websocket, on the next `heard()`. */
const theirs = (id: string, by: string, at: number, text: string) =>
  pages[id].push({ by, step: JSON.stringify({ stepType: 'replace', from: at, to: at, slice: { content: [{ type: 'text', text }] } }) });
const settle = () => act(() => vi.advanceTimersByTimeAsync(400));
const heard = () => {
  (client as unknown as { changed: (topic: string, tables: string[]) => void }).changed('pages', ['docUpdates']);
  return settle();
};

const editors: Record<string, Editor> = {};
function Page({ id }: { id: string }) {
  const carets = usePageCarets(client, id);
  useEffect(() => {
    carets.setLabel((writer) => writer.app ?? writer.member);
    const { prosemirrorPlugins } = carets.extension() as unknown as { prosemirrorPlugins: never[] };
    const editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      content,
      extensions: [
        ...nodes,
        syncExtension(
          client as never,
          id,
          api.prosemirror as never,
          { initialContent: content, initialVersion: 1 },
          { snapshotDebounceMs: 2 ** 31 - 1, onSyncError: () => {} },
        ),
        Extension.create({ name: 'carets', addProseMirrorPlugins: () => prosemirrorPlugins }),
      ],
    });
    signEdits(editor.state, ME);
    editors[id] = editor;
    return () => editor.destroy();
  }, [carets, id]);
  return null;
}
async function open(...ids: string[]) {
  for (const id of ids) pages[id] ??= [];
  await act(async () => root.render(ids.map((id) => <Page key={id} id={id} />)));
  await settle();
  asked = [];
}
const names = (id: string) => [...editors[id].view.dom.querySelectorAll('.doc-caret')].map((caret) => caret.textContent);
const text = (id: string) => editors[id].getText();
const stepsAsked = () => asked.filter((name) => name === 'getSteps').length;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  pages = {};
  asked = [];
  loseNext = false;
  const fetch = async (path: string, init?: RequestInit) => {
    if (path !== '/api/rpc') return Response.json({ pass: null });
    const { calls } = JSON.parse(String(init!.body)) as { calls: Call[] };
    return Response.json({ results: calls.map((call) => ({ status: 'success', ...answer(call) })) });
  };
  client = new ConvexReactClient('', { transport: { homeId: 'local', remote: false, origin: '', realtime: () => null, fetch } as never });
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  await client.close();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("asks once for somebody else's words, and names who wrote them", async () => {
  await open('A');
  theirs('A', 'agent:x:Claude', 4, '!');
  await heard();
  expect(text('A')).toBe('One!');
  expect(names('A')).toEqual(['Claude']);
  expect(stepsAsked()).toBe(1);
});

it('asks for nothing more when a refused save already brought their words', async () => {
  await open('A');
  theirs('A', 'person:eva:tab', 1, 'E');
  editors.A.commands.insertContentAt(4, '!');
  await settle();
  expect(text('A')).toBe('EOne!');
  expect(names('A')).toEqual(['eva']);
  expect(stepsAsked()).toBe(0);
});

it("asks when this page's own words came back ahead of theirs", async () => {
  await open('A');
  loseNext = true;
  editors.A.commands.insertContentAt(4, '!');
  await settle();
  theirs('A', 'person:eva:tab', 1, 'E');
  await heard();
  expect(text('A')).toBe('EOne!');
  expect(names('A')).toEqual(['eva']);
  expect(stepsAsked()).toBe(2);
});

it('gives two pages at one version their own writers', async () => {
  await open('A', 'B');
  theirs('A', 'person:eva:tab', 4, 'a');
  theirs('B', 'person:kim:tab', 4, 'b');
  await heard();
  expect([names('A'), names('B')]).toEqual([['eva'], ['kim']]);
  expect(stepsAsked()).toBe(2);
});

it('is not held up by a listener that throws, and leaves none behind', async () => {
  const listeners = (client as unknown as { answerListeners: Set<unknown> }).answerListeners;
  const said = vi.spyOn(console, 'error').mockImplementation(() => {});
  const stop = client.onAnswer(() => {
    throw new Error('broken');
  });
  await open('A');
  editors.A.commands.insertContentAt(4, '!');
  await settle();
  theirs('A', 'person:eva:tab', 1, 'E');
  await heard();
  expect(text('A')).toBe('EOne!');
  expect(names('A')).toEqual(['eva']);
  expect(said).toHaveBeenCalledTimes(2);
  expect(listeners.size).toBe(2);
  stop();
  await act(async () => root.render(null));
  expect(listeners.size).toBe(0);
});
