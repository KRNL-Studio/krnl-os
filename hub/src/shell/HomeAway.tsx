import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { notAnsweringText } from './notAnsweringText';

/** A probe that hangs is an answer too: no answer. */
const PROBE_TIMEOUT_MS = 5_000;
/** Pauses between asks, growing to ten seconds, the way src/lib/chunkReload.ts waits. */
const FIRST_PAUSE_MS = 1_000;
const LAST_PAUSE_MS = 10_000;

/** Whether this page's own address answers. A 5xx is a proxy or a server still starting, so not yet. */
export async function pageAnswers(): Promise<boolean> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(window.location.href, { method: 'HEAD', cache: 'no-store', signal: stop.signal });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** The page's files come from the app on this computer in its own window, whichever home is open there. Read here
 *  rather than from ./locality, which needs the homes: this screen is shown when the app itself failed to load. */
const locality = () => ('__KRNL_LOCAL__' in window ? 'local' : 'hosted');

/**
 * The whole window when a page file failed because the home that serves it is not answering (a local core stopped or
 * still starting, a server away). A reload now would land on the browser's own error page, so this says what is wrong,
 * asks again by itself, and reloads once the address answers. Try again asks at once.
 */
export function HomeAway({ reload = () => window.location.reload() }: { reload?: () => void }) {
  const [asking, setAsking] = useState(false);
  // Try again was pressed and the home still did not answer: say so, or the press seems to do nothing.
  const [still, setStill] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const pause = useRef(FIRST_PAUSE_MS);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flight = useRef<Promise<boolean> | null>(null);
  const gone = useRef(false);

  // One ask at a time: Try again during an ask waits for that one. Resolves to whether the home answered.
  const ask = () =>
    (flight.current ??= (async () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      const ok = await pageAnswers();
      flight.current = null;
      if (gone.current) return ok;
      if (ok) {
        reload();
        return ok;
      }
      timer.current = setTimeout(() => void ask(), pause.current);
      pause.current = Math.min(pause.current * 2, LAST_PAUSE_MS);
      return ok;
    })());

  useEffect(() => {
    gone.current = false;
    // This screen took the place of what had focus: start a keyboard or screen reader there.
    heading.current?.focus();
    timer.current = setTimeout(() => void ask(), pause.current);
    pause.current = Math.min(pause.current * 2, LAST_PAUSE_MS);
    return () => {
      gone.current = true;
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one watcher for the life of the screen
  }, []);

  const tryAgain = async () => {
    setAsking(true);
    setStill(false);
    pause.current = FIRST_PAUSE_MS;
    const ok = await ask();
    if (gone.current) return;
    setAsking(false);
    setStill(!ok);
  };

  // The same quiet panel as the last error screen (src/ErrorBoundary.tsx, spec 3.18). Its heading is the bar's
  // sentence without the full stop, as headings have none.
  return (
    <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
      <main
        data-slot="home-away"
        className="flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 text-center shadow-panel md:rounded-2xl"
      >
        <div role="alert">
          <h1 ref={heading} tabIndex={-1} className="type-section">
            {notAnsweringText(locality()).replace(/\.$/, '')}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">This page reloads by itself once it answers.</p>
        </div>
        <div className="mt-4 flex flex-wrap justify-center gap-1">
          <Button variant="ghost" size="sm" disabled={asking} focusableWhenDisabled onClick={() => void tryAgain()}>
            Try again
          </Button>
        </div>
        <p role="status" className="mt-2 text-xs text-muted-foreground">
          {still ? 'Still not answering. Trying again by itself.' : ''}
        </p>
      </main>
    </div>
  );
}

/** The whole window when the app's first file is missing and the home answers: it was replaced by an update, and
 *  this tab already reloaded for it in the last minute. Without this the window would stay blank. */
export function UpdatedScreen() {
  return (
    <div className="flex min-h-dvh flex-col bg-sidebar md:p-2">
      <main className="flex flex-1 flex-col items-center justify-center bg-background px-4 py-16 text-center shadow-panel md:rounded-2xl">
        <div role="alert">
          <h1 className="type-section">KRNL OS was updated</h1>
          <p className="mt-1 text-sm text-muted-foreground">Reload to get the new version</p>
        </div>
        <div className="mt-4 flex flex-wrap justify-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => window.location.reload()}>
            Reload the page
          </Button>
        </div>
      </main>
    </div>
  );
}
