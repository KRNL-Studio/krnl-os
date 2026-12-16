import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Hint } from '@/components/Hint';
import { useLocality } from '@/shell/locality';

/** Where closing the notice is kept, for the move it was about. Browser storage belongs to the new address, so it
 *  lasts as long as the core stays there. */
const CLOSED = 'atlas.desktop.portMoved.closed';

/** The port in an address such as `http://127.0.0.1:4321`, or the address itself if it has none. */
function portOf(origin: string) {
  try {
    return new URL(origin).port || origin;
  } catch {
    return origin;
  }
}

/** Where the desktop's core was before its port moved, as its `/api/config` says (krnl-desktop port.rs), or null
 *  when it has not moved. Asked only in the Local home of the desktop window, whose core this page is served by. */
export function useMovedFrom(): string | null {
  const local = useLocality() === 'local';
  const [from, setFrom] = useState<string | null>(null);
  useEffect(() => {
    if (!local) return;
    let live = true;
    fetch('/api/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { movedFrom?: unknown } | null) => {
        if (live && typeof body?.movedFrom === 'string') setFrom(body.movedFrom);
      })
      .catch(() => {
        /* The notice is a courtesy: with no answer there is nothing to say. */
      });
    return () => {
      live = false;
    };
  }, [local]);
  return local ? from : null;
}

function closedFor(key: string) {
  try {
    return localStorage.getItem(CLOSED) === key;
  } catch {
    return false;
  }
}

/** One line on the Connections page and in Settings, Devices when the desktop's port moved: MCP clients and
 *  device configs made at the old address no longer reach it (M10). Stays until closed. */
export function PortMovedNotice() {
  const from = useMovedFrom();
  const key = from ? `${from} ${window.location.origin}` : '';
  const [closed, setClosed] = useState(false);
  if (!from || closed || closedFor(key)) return null;
  const close = () => {
    try {
      localStorage.setItem(CLOSED, key);
    } catch {
      /* Storage may be unavailable: it stays closed until the page reloads. */
    }
    setClosed(true);
  };
  return (
    <Card className="mb-4 flex items-center gap-3 p-4 text-base" role="status">
      <p className="min-w-0 flex-1">
        The address changed to{' '}
        <span className="font-mono text-sm select-all">{window.location.origin}/api/mcp</span> because port{' '}
        {portOf(from)} was taken. Reconnect your MCP clients.
      </p>
      <Hint label="Close">
        <Button variant="ghost" size="icon-sm" aria-label="Close" onClick={close}>
          <X />
        </Button>
      </Hint>
    </Card>
  );
}
