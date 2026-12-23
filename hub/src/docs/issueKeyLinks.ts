// Issue keys such as LAU-1 typed in a page show as links to the issue, as they do in chat (F24). Only the view
// changes: the page still holds the plain text LAU-1, so saving, Markdown export and import keep it exactly, and a
// reader who cannot see the issue, or a backend without `issues:keys`, sees plain text.
// A click on a key opens the issue, as a click on a link in the page opens the link. With the keyboard, ⌘Enter
// (Ctrl+Enter elsewhere) opens the key or the page link at the cursor.
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { createExtension } from '@blocknote/core';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { keysIn, KEYS_PER_TEXT, splitKeys, type IssueRef } from '@/chat/issueKeys';
import { STATUS, STATUSES, type Status } from '@/issues/meta';
import { UNANSWERED, useIssueKeys } from '@/chat/useIssueKeys';
import { isMac, modifierShortcut } from '@/lib/keys';
import { movedLink } from '@/lib/movedLinks';
import type { DocumentEditor } from './databaseBlock';

/** Where a key's link goes, as `IssueKeyLink` in chat. */
export const issueHref = (workspaceId: string, issue: IssueRef) =>
  `/w/${workspaceId}/p/${issue.projectId}/issues/${issue.issueId}`;

/** Opens a link: in this tab, or in a new one when asked. */
export type OpenLink = (href: string, newTab: boolean) => void;

type Known = { workspaceId: string; issues: ReadonlyMap<string, IssueRef> };
type State = Known & { decorations: DecorationSet };
const NONE: Known = { workspaceId: '', issues: new Map() };

export const issueKeysPluginKey = new PluginKey<State>('issueKeyLinks');

/** How long the page rests after typing before its keys are read again and asked about. */
export const KEYS_PAUSE_MS = 400;

// A key looks like the page's other links (editor.css), in chat's weight (IssueKeyLink). Chat's status icon is left
// out: it would sit in the text being edited. A key never breaks at its hyphen, as LAU-1 did at phone width.
const LINK_CLASS = 'font-medium whitespace-nowrap';

/** Text where a key is not a reference: code, and text that is already a link. */
function plainText(node: ProseNode, parent: ProseNode | null) {
  if (!node.isText || parent?.type.spec.code) return false;
  return !node.marks.some((mark) => mark.type.name === 'link' || mark.type.name === 'code');
}

/** The distinct keys a page's text names, sorted, at most what one `issues:keys` call reads. */
export function keysInDoc(doc: ProseNode): string[] {
  const found = new Set<string>();
  doc.descendants((node, _pos, parent) => {
    if (found.size >= KEYS_PER_TEXT) return false;
    if (plainText(node, parent)) for (const key of keysIn(node.text ?? '')) found.add(key);
  });
  return [...found].sort().slice(0, KEYS_PER_TEXT);
}

const statusLabel = (status: string) =>
  (STATUSES as readonly string[]).includes(status) ? STATUS[status as Status].label : status;

/** What a screen reader says for a key: chat's hover card, in words. */
export const issueLabel = (issue: IssueRef) =>
  `${issue.key}${issue.current !== issue.key ? `, now ${issue.current}` : ''}: ${issue.title} (${statusLabel(issue.status)})`;

/** The links over the keys in `from`..`to` that name a known issue, outside code and links. */
function linksBetween(doc: ProseNode, from: number, to: number, known: Known): Decoration[] {
  const out: Decoration[] = [];
  doc.nodesBetween(from, to, (node, pos, parent) => {
    if (!plainText(node, parent)) return;
    let at = pos;
    for (const part of splitKeys(node.text ?? '', known.issues)) {
      if (typeof part === 'string') {
        at += part.length;
        continue;
      }
      const href = issueHref(known.workspaceId, part);
      const attrs = {
        'nodeName': 'a',
        href,
        'class': LINK_CLASS,
        'data-issue-key': part.key,
        'aria-label': issueLabel(part),
        'aria-keyshortcuts': isMac ? 'Meta+Enter' : 'Control+Enter',
      };
      out.push(Decoration.inline(at, at + part.key.length, attrs, { href }));
      at += part.key.length;
    }
  });
  return out;
}

/** A link over every key in the page that names a known issue, outside code and links. */
export function issueKeyDecorations(doc: ProseNode, known: Known): DecorationSet {
  if (!known.issues.size) return DecorationSet.empty;
  return DecorationSet.create(doc, linksBetween(doc, 0, doc.content.size, known));
}

/** The links after a change: the old ones moved with the text, and the text blocks each step touched read again.
 *  A step with no place of its own (one on the whole page) reads the whole page again. */
function afterChange(tr: Transaction, prev: State): DecorationSet {
  if (!prev.issues.size) return DecorationSet.empty;
  const doc = tr.doc;
  const blocks = new Map<number, number>();
  let whole = false;
  tr.steps.forEach((step, i) => {
    // Replace and mark steps have from and to; a node's attribute step has pos.
    const at = step as unknown as { from?: number; to?: number; pos?: number };
    let from = at.from ?? at.pos;
    let to = at.to ?? (at.pos === undefined ? undefined : at.pos + 1);
    if (from === undefined || to === undefined) {
      whole = true;
      return;
    }
    for (const map of tr.mapping.maps.slice(i)) {
      from = map.map(from, -1);
      to = map.map(to, 1);
    }
    doc.nodesBetween(Math.max(0, from - 1), Math.min(doc.content.size, to + 1), (node, pos) => {
      if (!node.isTextblock) return true;
      blocks.set(pos, pos + node.nodeSize);
      return false;
    });
  });
  if (whole) return issueKeyDecorations(doc, prev);
  let decorations = prev.decorations.map(tr.mapping, doc);
  for (const [from, to] of blocks) {
    decorations = decorations.remove(decorations.find(from, to)).add(doc, linksBetween(doc, from, to, prev));
  }
  return decorations;
}

/** The issue key or page link at the text cursor, or just before it, so ⌘Enter right after typing one opens it.
 *  `head` is where the cursor is, when the page knows better than `state` (see `cursorOf`). */
export function linkAtCursor(state: EditorState, head = state.selection.head): string | undefined {
  if (!state.selection.empty) return undefined;
  const decorations = issueKeysPluginKey.getState(state)?.decorations;
  const issue = decorations?.find(head, head).find((d) => d.from <= head && head <= d.to)?.spec.href as
    string | undefined;
  if (issue) return issue;
  const $head = state.doc.resolve(head);
  const marks = [...($head.nodeAfter?.marks ?? []), ...($head.nodeBefore?.marks ?? [])];
  const href = marks.find((mark) => mark.type.name === 'link')?.attrs.href as unknown;
  return typeof href === 'string' && href ? href : undefined;
}

/** Where the cursor is. Moved with the arrow keys, the page's cursor can be ahead of the editor's for a moment, so a
 *  shortcut pressed straight after the arrows would act where the cursor was before them. */
function cursorOf(view: EditorView): number {
  const selection = (view.root as Document).getSelection?.();
  const node = selection?.focusNode;
  if (!selection?.isCollapsed || !node || !view.dom.contains(node)) return view.state.selection.head;
  try {
    return view.posAtDOM(node, selection.focusOffset);
  } catch {
    return view.state.selection.head;
  }
}

/** The plugin that shows the links and opens them. `setKnownIssues` tells it which keys name an issue. */
export function issueKeysPlugin(open: OpenLink) {
  return new Plugin<State>({
    key: issueKeysPluginKey,
    state: {
      init: () => ({ ...NONE, decorations: DecorationSet.empty }),
      apply(tr, prev) {
        const known = tr.getMeta(issueKeysPluginKey) as Known | undefined;
        if (known) return { ...known, decorations: issueKeyDecorations(tr.doc, known) };
        if (!tr.docChanged) return prev;
        return { ...prev, decorations: afterChange(tr, prev) };
      },
    },
    props: {
      decorations: (state) => issueKeysPluginKey.getState(state)?.decorations,
      handleKeyDown(view, event) {
        if (event.key !== 'Enter') return false;
        const href = linkAtCursor(view.state, cursorOf(view));
        if (!href || !modifierShortcut(event, 'enter')) return false;
        open(href, false);
        return true;
      },
      handleDOMEvents: {
        click(view, event) {
          const target = event.target instanceof Element ? event.target : null;
          const link = target?.closest<HTMLAnchorElement>('a[data-issue-key]');
          if (!link || !view.dom.contains(link) || event.button !== 0 || event.shiftKey || event.altKey) return false;
          event.preventDefault();
          open(link.getAttribute('href') ?? '', event.metaKey || event.ctrlKey);
          return true;
        },
      },
    },
  });
}

/** Tells the plugin which keys name an issue this reader may see. Changes nothing in the page. */
export function setKnownIssues(view: EditorView, workspaceId: string, issues: ReadonlyMap<string, IssueRef>) {
  const now = issueKeysPluginKey.getState(view.state);
  if (!now || (now.workspaceId === workspaceId && now.issues === issues)) return;
  view.dispatch(view.state.tr.setMeta(issueKeysPluginKey, { workspaceId, issues }).setMeta('addToHistory', false));
}

/**
 * The editor's part, given when the editor is made (DocEditor.tsx). Its plugin then lives as long as the editor:
 * BlockNote mounts the view again when a page turns read-only or editable, and keeps only the plugins it was made
 * with. `useIssueKeyLinks` tells it how to open a link.
 */
export const IssueKeyLinks = createExtension(() => {
  let opener: OpenLink = () => {};
  return {
    key: 'issueKeyLinks',
    prosemirrorPlugins: [issueKeysPlugin((href, newTab) => opener(href, newTab))],
    setOpener: (next: OpenLink) => {
      opener = next;
    },
  } as const;
});

/** A link worth opening: a web address only, never `javascript:` or another scheme a page could carry. */
export function openable(href: string, origin = location.origin): URL | null {
  try {
    const url = new URL(href, origin);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url : null;
  } catch {
    return null;
  }
}

/** Issue keys in this editor's page as links, kept live through the same `issues:keys` lookup as chat. Nothing
 *  happens for an editor made without `IssueKeyLinks`. */
export function useIssueKeyLinks(editor: DocumentEditor, workspaceId: string | undefined) {
  const navigate = useNavigate();
  const links = editor.getExtension(IssueKeyLinks);
  useEffect(() => {
    links?.setOpener((href, newTab) => {
      const url = movedLink(href, workspaceId ?? '') ?? openable(href);
      if (!url) return;
      if (!newTab && url.origin === location.origin) void navigate(url.pathname + url.search + url.hash);
      else window.open(url.href, '_blank', 'noopener,noreferrer');
    });
  }, [links, navigate, workspaceId]);
  // The keys are read once typing rests, so a key being typed asks the core once, not at every digit.
  const [keys, setKeys] = useState<string[]>([]);
  useEffect(() => {
    if (!links) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      const next = keysInDoc(editor.prosemirrorState.doc);
      setKeys((now) => (now.join(' ') === next.join(' ') ? now : next));
    };
    read();
    const stop = editor.onChange(() => {
      clearTimeout(timer);
      timer = setTimeout(read, KEYS_PAUSE_MS);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [editor, links]);
  // While a new set of keys is asked about, the last answer stays, so the links already drawn do not blink.
  const answer = useIssueKeys(links ? (workspaceId ?? '') : '', keys);
  const [shown, setShown] = useState(answer);
  if (shown !== answer && (answer !== UNANSWERED || !keys.length)) setShown(answer);
  useEffect(() => {
    if (!links || !workspaceId) return;
    const tell = () => {
      const view = editor.prosemirrorView;
      if (view) setKnownIssues(view, workspaceId, shown);
    };
    tell();
    // A view mounted later (the page turned editable or read-only) is told too.
    return editor.onMount(tell);
  }, [editor, links, workspaceId, shown]);
}
