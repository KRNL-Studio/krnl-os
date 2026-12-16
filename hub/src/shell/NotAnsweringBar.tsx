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
  if (!online) return null;
  if (retryingAt !== null) {
    const seconds = secondsUntil(retryingAt, now);
    return (
      <div role="status" data-slot="rate-limited-bar" className={BAR}>
        <Hourglass className="size-3.5 text-faint-foreground" aria-hidden />
        {/* The count changes every second: read out once, as it stood when the wait began. */}
        <span aria-hidden className="tabular-nums">
          {rateLimitedText(seconds)}
        </span>
        <AnnouncedOnce text={rateLimitedText(seconds)} at={retryingAt} />
        <Button variant="ghost" size="xs" onClick={retry}>
          Try again
        </Button>
      </div>
    );
  }
  if (answering) return null;
  return (
    <div role="status" data-slot="not-answering-bar" className={BAR}>
      <CloudOff className="size-3.5 text-faint-foreground" aria-hidden />
      <span>{notAnsweringText(locality)}</span>
      <Button variant="ghost" size="xs" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

/** For screen readers: the text as it was when `at` was set, kept until `at` changes. */
function AnnouncedOnce({ text, at }: { text: string; at: number }) {
  const [kept, setKept] = useState({ text, at });
  if (kept.at !== at) setKept({ text, at });
  return <span className="sr-only">{kept.at === at ? kept.text : text}</span>;
}
