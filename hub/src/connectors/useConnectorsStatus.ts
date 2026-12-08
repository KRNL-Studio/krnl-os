import { useCallback, useEffect, useState } from 'react';
import { connectors, connectorsToken, type ConnectorsStatus } from './nativeConnectors';

/**
 * The connectors' status from this core. Only the desktop app's own core runs connectors, and it says so by
 * answering: `null` means this core does not, `undefined` that it is still being asked. A refused status (a locked
 * keychain, say) leaves it as it was, and `refresh` asks again.
 */
export function useConnectorsStatus() {
  const token = connectorsToken();
  const [status, setStatus] = useState<ConnectorsStatus | null | undefined>(token ? undefined : null);
  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      setStatus(await connectors(token, { operation: 'status' }));
    } catch {
      // Keep what was shown. The next ask may work.
    }
  }, [token]);
  useEffect(() => {
    if (!token) return;
    let live = true;
    connectors(token, { operation: 'status' }).then(
      (next) => live && setStatus(next),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [token]);
  return { token, status, setStatus, refresh };
}

export type ConnectorsState = ReturnType<typeof useConnectorsStatus>;
