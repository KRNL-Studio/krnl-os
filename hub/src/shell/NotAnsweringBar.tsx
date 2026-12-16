import { CloudOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useHomeAnswering } from '@/backend/react';
import { useOnline } from './OfflineBar';
import { useLocality } from './locality';

/** What the bar says: the app on this computer, or a server somewhere else. */
export function notAnsweringText(locality: 'local' | 'hosted'): string {
  return locality === 'local'
    ? 'KRNL OS on this computer is not running, or is still starting.'
    : 'Cannot reach the server.';
}

/**
 * Shown when the home stops answering while the page is open (the app on this computer was closed or is starting,
 * or the server is down): the offline bar's look (spec 3.18), with Try again. The page keeps what it shows, and the
 * bar goes by itself once the home answers again. The offline bar speaks instead while the browser has no network.
 */
export function NotAnsweringBar() {
  const { answering, retry } = useHomeAnswering();
  const online = useOnline();
  const locality = useLocality();
  if (answering || !online) return null;
  return (
    <div
      role="status"
      data-slot="not-answering-bar"
      className="flex min-h-8 shrink-0 flex-wrap items-center justify-center gap-x-2 bg-raised px-4 py-1 text-center text-xs text-muted-foreground select-none md:rounded-t-2xl"
    >
      <CloudOff className="size-3.5 text-faint-foreground" aria-hidden />
      <span>{notAnsweringText(locality)}</span>
      <Button variant="ghost" size="xs" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}
