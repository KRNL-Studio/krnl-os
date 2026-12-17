import { useEffect, useSyncExternalStore } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { ShortcutId } from '@/lib/shortcuts';

/**
 * What the page on screen offers the command menu's Suggestions group (docs/design/kernel-ui-spec.md 4.5): its own
 * actions, at most four, shown first while the query is empty. A page calls `useCommandSuggestions` with what it
 * offers; the menu adds what it knows from the route (Copy link on an issue). A project's pages have a group of their
 * own after this one.
 */
export type CommandSuggestion = {
  id: string;
  label: string;
  icon: LucideIcon;
  /** A word or two after the label, in text-3: the project, the record. */
  meta?: string;
  shortcut?: ShortcutId;
  onSelect: () => void;
};

const registered = new Map<symbol, readonly CommandSuggestion[]>();
const listeners = new Set<() => void>();
let snapshot: readonly CommandSuggestion[] = [];

function publish() {
  snapshot = [...registered.values()].flat();
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The suggestions every mounted page offers, in the order they were offered. */
export function useRegisteredSuggestions(): readonly CommandSuggestion[] {
  return useSyncExternalStore(subscribe, () => snapshot, () => snapshot);
}

/** Offer the command menu these suggestions while the calling page is mounted. Pass a memoised list. */
export function useCommandSuggestions(items: readonly CommandSuggestion[]) {
  useEffect(() => {
    const key = Symbol('suggestions');
    registered.set(key, items);
    publish();
    return () => {
      registered.delete(key);
      publish();
    };
  }, [items]);
}
