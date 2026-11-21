import { Fragment, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey, type SelectionBookmark } from '@tiptap/pm/state';
import { MAX_PASTED_FILES, TOO_MANY_PASTED_FILES } from '../../shared/fileCopy';

/** Copy each private file before its URL can enter the page's collaborative document. */
export function filePaste(
  fileId: (url: string) => string | undefined,
  copy: (ids: string[]) => Promise<string[]>,
  report: (error: unknown) => void,
) {
  const key = new PluginKey<Map<symbol, SelectionBookmark>>('documentFilePaste');
  return new Plugin({
    key,
    state: {
      init: () => new Map<symbol, SelectionBookmark>(),
      apply(tr, pending) {
        const change = tr.getMeta(key) as { token: symbol; bookmark?: SelectionBookmark } | undefined;
        if (!change && (!tr.docChanged || !pending.size)) return pending;
        const next = new Map([...pending].map(([token, anchor]) => [token, anchor.map(tr.mapping)]));
        if (change?.bookmark) next.set(change.token, change.bookmark);
        else if (change) next.delete(change.token);
        return next;
      },
    },
    props: {
      handlePaste(view, _event, slice) {
        if (!view.editable) return false;
        const ids = new Set<string>();
        const idOf = (url: unknown) => typeof url === 'string' ? fileId(url) : undefined;
        slice.content.descendants((node) => {
          const id = idOf(node.attrs.url);
          if (id) ids.add(id);
          for (const mark of node.marks) {
            const id = idOf(mark.attrs.href);
            if (id) ids.add(id);
          }
        });
        if (!ids.size) return false;
        if (ids.size > MAX_PASTED_FILES) {
          report(new Error(TOO_MANY_PASTED_FILES));
          return true;
        }
        const storageIds = [...ids];
        const token = Symbol();
        const selected = view.state.selection.content();
        view.dispatch(view.state.tr.setMeta(key, { token, bookmark: view.state.selection.getBookmark() }));
        void copy(storageIds).then((copiedIds) => {
          if (view.isDestroyed) return;
          const bookmark = key.getState(view.state)?.get(token);
          if (!bookmark) return;
          const tr = view.state.tr.setMeta(key, { token });
          if (!view.editable) {
            view.dispatch(tr);
            return;
          }
          const copies = new Map(storageIds.map((id, index) => [id, copiedIds[index]]));
          const urlFor = (url: unknown) => {
            const id = idOf(url);
            const copied = id && copies.get(id);
            return copied ? `atlas://file/${copied}` : url;
          };
          const rewrite = (content: Fragment): Fragment => {
            const nodes = [];
            for (let index = 0; index < content.childCount; index++) {
              const node = content.child(index);
              const marks = node.marks.map((mark) => {
                const href = urlFor(mark.attrs.href);
                return href === mark.attrs.href ? mark : mark.type.create({ ...mark.attrs, href });
              });
              const url = urlFor(node.attrs.url);
              const attrs = url === node.attrs.url ? node.attrs : { ...node.attrs, url };
              nodes.push(node.isText ? node.mark(marks) : node.type.create(attrs, rewrite(node.content), marks));
            }
            return Fragment.fromArray(nodes);
          };
          const pasted = new Slice(rewrite(slice.content), slice.openStart, slice.openEnd);
          const target = bookmark.resolve(tr.doc);
          // Follow intervening changes without overwriting text that arrived in the old selection.
          if (!target.content().eq(selected)) tr.replaceRange(target.to, target.to, pasted);
          else if (target.eq(tr.selection)) tr.replaceSelection(pasted).scrollIntoView();
          else tr.replaceRange(target.from, target.to, pasted);
          view.dispatch(tr.setMeta('paste', true).setMeta('uiEvent', 'paste'));
        }).catch((error) => {
          if (view.isDestroyed) return;
          view.dispatch(view.state.tr.setMeta(key, { token }));
          report(error);
        });
        return true;
      },
    },
  });
}
