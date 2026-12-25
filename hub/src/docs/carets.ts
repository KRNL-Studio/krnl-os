// Whose words just arrived. When someone else's edit lands in an open page, whether a person's or an AI's, a caret
// with their name stands where they are writing. An AI's new words are tinted until it has been quiet for a while.
//
// The name is never guessed. Each edit's client id says who sent it (`own_client_id` and `written_by` in
// krnl-api's prosemirror.rs), and an edit without one shows no caret. Nothing here changes the page: the carets are
// drawn over it, and they move with the text like a bookmark.
import { useEffect, useState } from 'react';
import { createExtension } from '@blocknote/core';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { ConvexReactClient } from 'convex/react';
import type { DocumentEditor } from './databaseBlock';
import { api } from '../../shared/api';

/** Who made an edit: a member, and the app they made it with when it was an AI's (`agent:mem_1:Claude`). */
export type Writer = { member: string; agent: boolean; app?: string };

/** How long after someone's last edit their caret stays. */
export const CARET_MS = 20_000;
/** More than this share of a long page changed at once says nothing about where to look, so nothing is tinted. */
const MOST_OF_A_PAGE = 0.5;
const LONG_PAGE = 2_000;

export function writerOf(clientId: unknown): Writer | null {
  const [, kind, member, app] = /^(agent|person):([^:]+)(?::(.+))?$/.exec(String(clientId)) ?? [];
  if (!member) return null;
  return kind === 'agent' ? { member, agent: true, ...(app && { app }) } : { member, agent: false };
}

/** The client id of this page: who is typing, and which tab. */
export const clientIdFor = (member: string) => `person:${member}:${Math.random().toString(36).slice(2, 10)}`;

/** Makes the sync send this page's own edits under `clientId`. Done once, before anything is sent. */
export function signEdits(state: EditorState, clientId: string) {
  for (const plugin of state.plugins) {
    if ((plugin as unknown as { key: string }).key !== COLLAB) continue;
    (plugin.spec as { config: { clientID: string } }).config.clientID = clientId;
  }
}

const COLLAB = 'collab$';
const keyOf = (writer: Writer) => `${writer.agent}:${writer.member}:${writer.app ?? ''}`;

type Range = { from: number; to: number; step: number };
/** Edits that landed together: `count` of them, up to `version`. */
export type Arrival = { id: number; version: number; count: number };
type Carets = { arrival: Arrival | null; waiting: Map<number, Range[]>; drawn: DecorationSet };
type Said =
  | { arrival: number; writers: (Writer | null)[]; label: (writer: Writer) => string | undefined }
  | { quiet: string };

export const caretsKey = new PluginKey<Carets>('writerCarets');

/** Where the others' steps are in a transaction. The sync takes this page's unsent steps out, puts the others' in,
 *  then makes its own again over them. */
function others(tr: Transaction): { first: number; count: number; version: number } | null {
  const collab = tr.getMeta(COLLAB) as { version: number; unconfirmed: unknown[] } | undefined;
  const first = tr.getMeta('rebased') as number | undefined;
  if (!collab || first === undefined) return null;
  const count = tr.steps.length - first - collab.unconfirmed.length;
  return count > 0 ? { first, count, version: collab.version } : null;
}

function rangesOf(tr: Transaction, first: number, count: number): Range[] {
  const found: Range[] = [];
  for (let i = first; i < first + count; i++) {
    const rest = tr.mapping.slice(i + 1);
    tr.mapping.maps[i].forEach((_from, _to, from, to) => {
      const start = rest.map(from, 1);
      found.push({ from: start, to: Math.max(start, rest.map(to, -1)), step: i - first });
    });
  }
  return found;
}

/** The end of the last line of text in a range, where a caret can stand. */
function lastLine(doc: ProseNode, { from, to }: Range): number | null {
  let at: number | null = null;
  doc.nodesBetween(from, Math.max(to, Math.min(from + 1, doc.content.size)), (node, pos) => {
    if (!node.isTextblock) return true;
    at = Math.max(pos + 1, Math.min(to, pos + 1 + node.content.size));
    return false;
  });
  return at;
}

function caretElement(label: string, agent: boolean) {
  const caret = document.createElement('span');
  caret.className = 'doc-caret';
  caret.contentEditable = 'false';
  // The line under the title says who is writing (DocPage), so the caret is only for the eye.
  caret.setAttribute('aria-hidden', 'true');
  if (agent) caret.dataset.agent = '';
  caret.append(Object.assign(document.createElement('span'), { textContent: label }));
  return caret;
}

function drawn(state: Carets, doc: ProseNode, said: Extract<Said, { arrival: number }>): DecorationSet {
  const byWriter = new Map<string, { writer: Writer; ranges: Range[] }>();
  for (const range of state.waiting.get(said.arrival) ?? []) {
    const writer = said.writers[range.step];
    if (!writer) continue;
    const entry = byWriter.get(keyOf(writer)) ?? { writer, ranges: [] };
    entry.ranges.push(range);
    byWriter.set(keyOf(writer), entry);
  }
  let set = state.drawn;
  for (const [key, { writer, ranges }] of byWriter) {
    const label = said.label(writer);
    if (!label) continue;
    const add: Decoration[] = [];
    const size = ranges.reduce((sum, { from, to }) => sum + to - from, 0);
    const tint = writer.agent && (size < LONG_PAGE || size < doc.content.size * MOST_OF_A_PAGE);
    if (tint) {
      for (const { from, to } of ranges)
        if (to > from) add.push(Decoration.inline(from, to, { class: 'doc-written' }, { writer: key }));
    }
    const places = ranges.map((range) => lastLine(doc, range)).filter((at) => at !== null);
    if (places.length) {
      set = set.remove(set.find(undefined, undefined, (spec) => spec.writer === key && !!spec.caret));
      const spec = { writer: key, caret: true, side: 1, key: `${key}:${label}`, ignoreSelection: true };
      add.push(Decoration.widget(Math.max(...places), () => caretElement(label, writer.agent), spec));
    }
    set = set.add(doc, add);
  }
  return set;
}

/**
 * Keeps a caret's name in sight. At the end of a line it hangs beside the caret; inside a line it stands above, off
 * the words after it. Where it would pass the right edge, as on a phone, it hangs to the left instead.
 */
export function placeLabels(view: EditorView) {
  const carets = view.dom.querySelectorAll<HTMLElement>('.doc-caret');
  if (!carets.length) return;
  const edge = Math.min(view.dom.getBoundingClientRect().right, document.documentElement.clientWidth);
  const found = Array.from(carets, (caret) => {
    const at = view.state.doc.resolve(view.posAtDOM(caret, 0));
    return {
      caret,
      flip: caret.getBoundingClientRect().left + (caret.lastElementChild as HTMLElement).offsetWidth + 4 > edge,
      inside: at.parentOffset < at.parent.content.size,
    };
  });
  for (const { caret, flip, inside } of found) {
    caret.toggleAttribute('data-flip', flip);
    caret.toggleAttribute('data-inside', inside);
  }
}

export function caretsPlugin(landed: (view: EditorView, arrival: Arrival) => void, closed: () => void = () => {}) {
  return new Plugin<Carets>({
    key: caretsKey,
    state: {
      init: () => ({ arrival: null, waiting: new Map(), drawn: DecorationSet.empty }),
      apply(tr, prev) {
        const said = tr.getMeta(caretsKey) as Said | undefined;
        if (!tr.docChanged && !said) return prev;
        let { arrival, waiting, drawn: set } = prev;
        if (tr.docChanged) {
          const moved = ({ from, to, step }: Range) => {
            const start = tr.mapping.map(from, 1);
            return { from: start, to: Math.max(start, tr.mapping.map(to, -1)), step };
          };
          waiting = new Map([...waiting].map(([id, ranges]) => [id, ranges.map(moved)]));
          set = set.map(tr.mapping, tr.doc);
          const theirs = others(tr);
          if (theirs) {
            arrival = { id: (arrival?.id ?? 0) + 1, version: theirs.version, count: theirs.count };
            waiting.set(arrival.id, rangesOf(tr, theirs.first, theirs.count));
          }
        }
        if (said && 'quiet' in said) {
          set = set.remove(set.find(undefined, undefined, (spec) => spec.writer === said.quiet));
        } else if (said) {
          set = drawn({ arrival, waiting, drawn: set }, tr.doc, said);
          waiting = new Map(waiting);
          waiting.delete(said.arrival);
        }
        return { arrival, waiting, drawn: set };
      },
    },
    props: { decorations: (state) => caretsKey.getState(state)?.drawn },
    view(view) {
      let frame = 0;
      const place = () => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => placeLabels(view));
      };
      const size = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
      size?.observe(view.dom);
      return {
        update(now, before) {
          const [state, last] = [caretsKey.getState(now.state), caretsKey.getState(before)];
          if (state?.arrival && state.arrival !== last?.arrival) landed(now, state.arrival);
          if (state?.drawn !== last?.drawn) place();
        },
        destroy() {
          cancelAnimationFrame(frame);
          size?.disconnect();
          closed();
        },
      };
    },
  });
}

/** Asks who sent `count` edits after `version`. */
type Ask = (version: number, count: number) => Promise<unknown[]>;

/**
 * The carets of one open page. `ask` finds out who sent the edits that landed; a caller that already knows (the
 * desktop app's sync, which hears it with the edits) leaves it out and calls `name`.
 */
export function writerCarets(ask?: Ask) {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const listeners = new Set<() => void>();
  let label: (writer: Writer) => string | undefined = () => undefined;
  let shown: string[] = [];
  const tell = () => {
    const next = [...new Set([...timers.keys()].map((key) => labels.get(key)!))];
    if (next.join('\n') === shown.join('\n')) return;
    shown = next;
    listeners.forEach((listener) => listener());
  };
  const labels = new Map<string, string>();
  const say = (view: EditorView, said: Said) => {
    if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(caretsKey, said).setMeta('addToHistory', false));
  };
  const name = (view: EditorView, arrival: Arrival, clientIds: unknown[]) => {
    if (view.isDestroyed) return;
    // A caret drawn into a word being composed would end the input method's session.
    if (view.composing) {
      setTimeout(() => name(view, arrival, clientIds), 300);
      return;
    }
    const writers = clientIds.map(writerOf);
    say(view, { arrival: arrival.id, writers, label });
    for (const writer of writers) {
      const known = writer && label(writer);
      if (!known) continue;
      const key = keyOf(writer);
      labels.set(key, known);
      clearTimeout(timers.get(key));
      timers.set(key, setTimeout(() => {
        timers.delete(key);
        say(view, { quiet: key });
        tell();
      }, CARET_MS));
    }
    tell();
  };
  const plugin = caretsPlugin(
    (view, arrival) => {
      // The last `count` of the steps up to this version; the ones before them were this page's own.
      ask?.(arrival.version - arrival.count, arrival.count).then(
        (clientIds) => name(view, arrival, clientIds),
        () => {},
      );
    },
    () => {
      timers.forEach((timer) => clearTimeout(timer));
      timers.clear();
    },
  );
  return {
    extension: createExtension({ key: 'writerCarets', prosemirrorPlugins: [plugin] }),
    /** Says who sent the edits that have just landed. */
    name(view: EditorView, clientIds: unknown[]) {
      const arrival = caretsKey.getState(view.state)?.arrival;
      if (arrival) name(view, arrival, clientIds.slice(-arrival.count));
    },
    /** How to name a writer; nothing for one nobody here may name. */
    setLabel(next: typeof label) {
      label = next;
    },
    get writing() {
      return shown;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
export type WriterCarets = ReturnType<typeof writerCarets>;

/**
 * The carets of page `id`, for the life of its editor. The answer that brought the edits, to the sync's `getSteps` or to a
 * save refused with `needs-rebase`, already says who sent them. So the last one is kept, and the core is asked only when
 * it is not about the edits that landed.
 */
export function usePageCarets(client: ConvexReactClient, id: string): WriterCarets {
  const [page] = useState(() => {
    let last: { version: number; clientIds: unknown[] } | null = null;
    return {
      listen: () =>
        client.onAnswer((name, args, value) => {
          if (name.startsWith('prosemirror:') && args.id === id && value?.clientIds)
            last = { version: args.version, clientIds: value.clientIds };
        }),
      carets: writerCarets(async (version, count) => {
        const known = last?.version === version && last.clientIds.length >= count;
        const { clientIds } = known ? last! : await client.query(api.prosemirror.getSteps, { id, version });
        return clientIds.slice(0, count);
      }),
    };
  });
  useEffect(() => page.listen(), [page]);
  return page.carets;
}

/** Names the carets, and tells the page who is writing. */
export function useWriterCarets(
  carets: WriterCarets,
  label: ((writer: Writer) => string | undefined) | undefined,
  onWriting?: (names: string[]) => void,
) {
  useEffect(() => carets.setLabel(label ?? (() => undefined)), [carets, label]);
  useEffect(() => {
    if (!onWriting) return;
    const stop = carets.subscribe(() => onWriting(carets.writing));
    return () => {
      stop();
      onWriting([]);
    };
  }, [carets, onWriting]);
}

/** Signs this page's edits as `member`'s, for the carets others see. */
export function useSignedEdits(editor: DocumentEditor | null | undefined, member: string | undefined) {
  useEffect(() => {
    if (editor && member) signEdits(editor.prosemirrorState, clientIdFor(member));
  }, [editor, member]);
}
