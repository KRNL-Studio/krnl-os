import { CloudOff, Hourglass } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useHomeAnswering } from 'convex/react';
import { useOnline } from './OfflineBar';
import { useLocality } from './locality';
import { useNow } from './useNow';
import { notAnsweringText, rateLimitedSpoken, rateLimitedText, secondsUntil } from './barText';

const BAR =
  'flex min-h-8 shrink-0 flex-wrap items-center justify-center gap-x-2 bg-raised px-4 py-1 text-center text-xs text-muted-foreground select-none md:rounded-t-2xl';

/**
 * Shown when the home stops answering while the page is open (the app on this computer was closed or is starting,
 * or the server is down), or refuses this account for too many requests for a while: the offline bar's look (spec
 * 3.18), with Try again. The page keeps what it shows, and the bar goes by itself once the home answers again. The
 * offline bar speaks instead while the browser has no network.
 */
export function NotAnsweringBar() {
  const { answering, retryingAt = null, retry } = useHomeAnswering();
  const online = useOnline();
  const locality = useLocality();
  const now = useNow(online && retryingAt !== null);
  const limited = online && retryingAt !== null;
  const away = online && !limited && !answering;
  return (
    <>
      {/* Mounted before there is anything to say, so screen readers hear the words when they come. The bars below
          only show them. */}
      <div role="status" className="sr-only">
        {limited ? rateLimitedSpoken(retryingAt) : away ? notAnsweringText(locality) : ''}
      </div>
      {limited && (
        <div data-slot="rate-limited-bar" className={BAR}>
          <Hourglass className="size-3.5 text-faint-foreground" aria-hidden />
          <span aria-hidden className="tabular-nums">
            {rateLimitedText(secondsUntil(retryingAt, now))}
          </span>
          <Button variant="ghost" size="xs" onClick={retry}>
            Try again
          </Button>
        </div>
      )}
      {away && (
        <div data-slot="not-answering-bar" className={BAR}>
          <CloudOff className="size-3.5 text-faint-foreground" aria-hidden />
          <span aria-hidden>{notAnsweringText(locality)}</span>
          <Button variant="ghost" size="xs" onClick={retry}>
            Try again
          </Button>
        </div>
      )}
    </>
  );
}
