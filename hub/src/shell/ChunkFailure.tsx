import { useLayoutEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { offline, reloadForUpdate } from '@/lib/chunkReload';
import { useOnline } from './OfflineBar';
import { chunkLine } from './chunkLine';

/** The landing demos also use this outside the router and backend provider. */
export function ChunkFailure({ answering = true, fullPage = false }: { answering?: boolean; fullPage?: boolean }) {
  const online = useOnline();
  const [away] = useState(offline);
  const [reloading, setReloading] = useState(true);
  useLayoutEffect(() => {
    if (answering && reloading) return reloadForUpdate(() => setReloading(false));
  }, [answering, reloading]);
  const line = chunkLine(reloading, online, answering, away);
  return (
    <div
      role="alert"
      data-slot="error-panel"
      className={
        fullPage
          ? 'flex min-h-dvh flex-col items-center justify-center bg-background px-4 text-center'
          : 'flex flex-1 flex-col items-center px-4 pt-24 pb-16 text-center'
      }
    >
      <p className="text-sm text-muted-foreground">{line.text}</p>
      {(line.reload || !reloading) && (
        <Button
          disabled={!line.reload}
          className="mt-4"
          variant={fullPage ? 'secondary' : 'ghost'}
          size="sm"
          onClick={() => window.location.reload()}
        >
          Reload
        </Button>
      )}
    </div>
  );
}
