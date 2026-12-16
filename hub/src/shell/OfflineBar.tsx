import { useSyncExternalStore } from 'react';
import { WifiOff } from 'lucide-react';
import { useLocality, type Locality } from './locality';

function subscribe(change: () => void) {
  window.addEventListener('online', change);
  window.addEventListener('offline', change);
  return () => {
    window.removeEventListener('online', change);
    window.removeEventListener('offline', change);
  };
}

/** Whether the browser says it has a network. */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine, () => true);
}

/** What the offline bar says. A hosted workspace's changes wait for the network; the desktop app's Local home keeps
 *  its data on this computer, so nothing there waits to sync. */
export function offlineLine(locality: Locality): string {
  return locality === 'local'
    ? 'You are offline. Your work here is saved on this computer.'
    : 'You are offline. Changes will sync when you reconnect.';
}

/**
 * The offline bar (docs/design/kernel-ui-spec.md 3.18): 32 px across the top of the panel, text-2 on the raised
 * ground. Nothing shows while online.
 */
export function OfflineBar() {
  const online = useOnline();
  const locality = useLocality();
  if (online) return null;
  return (
    <div
      role="status"
      data-slot="offline-bar"
      className="flex h-8 shrink-0 items-center justify-center gap-2 bg-raised px-4 text-xs text-muted-foreground select-none md:rounded-t-2xl"
    >
      <WifiOff className="size-3.5 text-faint-foreground" aria-hidden />
      {offlineLine(locality)}
    </div>
  );
}
