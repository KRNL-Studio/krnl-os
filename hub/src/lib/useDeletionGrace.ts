import { useCallback, useSyncExternalStore } from 'react';

export function useDeletionGrace(at: number | undefined) {
  const subscribe = useCallback((notify: () => void) => {
    const remaining = (at ?? 0) - Date.now();
    if (remaining <= 0) return () => {};
    const timer = window.setTimeout(notify, remaining);
    return () => window.clearTimeout(timer);
  }, [at]);
  return useSyncExternalStore(subscribe, () => at !== undefined && Date.now() < at);
}
