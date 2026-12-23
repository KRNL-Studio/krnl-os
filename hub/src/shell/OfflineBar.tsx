import { useSyncExternalStore } from 'react';
import { WifiOff } from 'lucide-react';
import { useLocality } from './locality';
import { offlineLine } from './offlineLine';
import '@/components/ui/states.css';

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

/** One line across the top of the page while there is no network. Nothing shows while online. */
export function OfflineBar() {
  const online = useOnline();
  const locality = useLocality();
  if (online) return null;
  return (
    <div
      role="status"
      data-slot="offline-bar"
      className="panel-bar"
    >
      <WifiOff aria-hidden />
      {offlineLine(locality)}
    </div>
  );
}
