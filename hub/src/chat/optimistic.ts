import { useMutation } from 'convex/react';
import type { OptimisticLocalStore } from 'convex/browser';
import type { FunctionReturnType } from 'convex/server';
import { api, type Id } from '../../shared/api';

type Item = FunctionReturnType<typeof api.messages.list>['page'][number];
type MessageId = Id<'messages'>;

function changeMessages(store: OptimisticLocalStore, ids: MessageId[], patch?: Partial<Item['message']>) {
  const selected = new Set(ids);
  const removed = new Map<MessageId, Set<MessageId>>();
  const threads = store.getAllQueries(api.messages.thread);
  if (!patch) {
    for (const { value } of threads) {
      if (!value) continue;
      for (const { message } of value.replies) {
        if (!selected.has(message._id)) continue;
        const id = value.root.message._id;
        const replies = removed.get(id) ?? new Set<MessageId>();
        replies.add(message._id);
        removed.set(id, replies);
      }
    }
  }
  const changed = ({ message }: Item) => selected.has(message._id) || removed.has(message._id);
  const change = (item: Item): Item | null => {
    let { message } = item;
    const count = removed.get(message._id)?.size;
    if (count) message = { ...message, replyCount: Math.max(0, (message.replyCount ?? 0) - count) };
    if (selected.has(message._id) && patch) return { ...item, message: { ...message, ...patch } };
    if (!selected.has(message._id) && !message.deletedAt) return count ? { ...item, message } : item;
    if (!message.replyCount) return null;
    return {
      ...item,
      message: {
        ...message,
        body: '_This message was deleted._',
        deletedAt: Date.now(),
        files: undefined,
        mentions: [],
        editedAt: undefined,
        needsReply: undefined,
        noOneAsked: undefined,
        resolved: undefined,
      },
    };
  };
  const update = (items: Item[]) =>
    items.map((item) => (changed(item) ? change(item) : item)).filter((item) => item !== null);
  for (const query of [api.messages.list, api.messages.threads]) {
    for (const { args, value } of store.getAllQueries(query)) {
      if (value?.page.some(changed)) store.setQuery(query, args, { ...value, page: update(value.page) });
    }
  }
  for (const { args, value } of threads) {
    if (!value || !(changed(value.root) || value.replies.some(changed))) continue;
    const root = change(value.root);
    store.setQuery(api.messages.thread, args, root && { ...value, root, replies: update(value.replies) });
  }
}

const edit = (store: OptimisticLocalStore, a: { id: MessageId; body: string }) =>
  changeMessages(store, [a.id], { body: a.body, editedAt: Date.now() });
const remove = (store: OptimisticLocalStore, a: { id: MessageId }) => changeMessages(store, [a.id]);
const removeMany = (store: OptimisticLocalStore, a: { ids: MessageId[] }) => changeMessages(store, a.ids);
const resolve = (store: OptimisticLocalStore, a: { id: MessageId; resolved: boolean }) =>
  changeMessages(store, [a.id], { resolved: a.resolved });

export function useEditMessage() {
  return useMutation(api.messages.edit).withOptimisticUpdate(edit);
}
export function useRemoveMessage() {
  return useMutation(api.messages.remove).withOptimisticUpdate(remove);
}
export function useRemoveMessages() {
  return useMutation(api.messages.removeMany).withOptimisticUpdate(removeMany);
}
export function useResolveMessage() {
  return useMutation(api.messages.resolve).withOptimisticUpdate(resolve);
}
