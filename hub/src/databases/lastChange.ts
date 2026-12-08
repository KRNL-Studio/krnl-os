import { useCallback, useSyncExternalStore } from 'react';

// A database's last change belongs to the current member for this session. The view and
// row page can unmount while a save is still in flight.
const batches = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLastDatabaseChange(databaseId: string, memberId: string) {
  const key = JSON.stringify([databaseId, memberId]);
  const getBatch = () => batches.get(key);
  const batch = useSyncExternalStore(subscribe, getBatch, getBatch);
  const remember = useCallback(
    (next: string) => {
      batches.set(key, next);
      for (const listener of listeners) listener();
    },
    [key],
  );
  const forget = useCallback(
    (undone: string) => {
      if (batches.get(key) !== undone) return;
      batches.delete(key);
      for (const listener of listeners) listener();
    },
    [key],
  );
  return { batch, remember, forget };
}
