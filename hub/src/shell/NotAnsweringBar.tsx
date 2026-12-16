import { useEffect, useState } from 'react';
import { CloudOff, Hourglass } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useHomeAnswering } from '@/backend/react';
import { useOnline } from './OfflineBar';
import { useLocality } from './locality';
import { notAnsweringText } from './notAnsweringText';

export { notAnsweringText };

/** Whole seconds until `at`, never below 1: the bar shows while the wait runs, and the client asks again at `at`. */
export function secondsUntil(at: number, now: number): number {
  return Math.max(1, Math.ceil((at - now) / 1000));
}

/** What the bar says while the server refuses this account for too many requests. */
export function rateLimitedText(seconds: number): string {
  return `Too many requests. Trying again in ${seconds} s.`;
}

/** What a screen reader hears of the wait, once: the time it ends, which stays true, rather than a count that does
 *  not. */
export function rateLimitedSpoken(at: number): string {
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return `Too many requests. Trying again at ${time}.`;
}

/** The time now, read again every second while `on`. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

const BAR =
  'flex min-h-8 shrink-0 flex-wrap items-center justify-center gap-x-2 bg-raised px-4 py-1 text-center text-xs text-muted-foreground select-none md:rounded-t-2xl';

/**
 * Shown when the home stops answering while the page is open (the app on this computer was closed or is starting,
 * or the server is down), or refuses this account for too many requests for a while: the offline bar's look (spec
 * 3.18), with Try again. The page keeps what it shows, and the bar goes by itself once the home answers again. The
 * offline bar speaks instead while the browser has no network.
 */
export function NotAnsweringBar() {
  const { answering, retryingAt, retry } = useHomeAnswering();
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
