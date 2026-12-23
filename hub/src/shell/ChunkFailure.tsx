import { useLayoutEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { offline, reloadForUpdate } from '@/lib/chunkReload';
import { useOnline } from './OfflineBar';
import { chunkLine } from './chunkLine';

export function ChunkFailure({ answering = true, fullPage = false }: { answering?: boolean; fullPage?: boolean }) {
  const online = useOnline();
  const [away] = useState(offline);
  const [reloading, setReloading] = useState(true);
  useLayoutEffect(() => {
    if (answering && reloading) return reloadForUpdate(() => setReloading(false));
  }, [answering, reloading]);
  const line = chunkLine(reloading, online, answering, away);
  return (
    <Empty alert line={line.text} className={fullPage ? 'min-h-dvh bg-background' : undefined}>
      {(line.reload || !reloading) && (
        <Button disabled={!line.reload} variant="secondary" onClick={() => window.location.reload()}>
          Reload
        </Button>
      )}
    </Empty>
  );
}
