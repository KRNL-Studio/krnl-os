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
  // Whether the last ask failed: before any answer, Settings says so instead of waiting for good.
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(async () => {
    if (!token) return;
    try {
      setStatus(await connectors(token, { operation: 'status' }));
      setFailed(false);
    } catch {
      // Keep what was shown. The next ask may work.
      setFailed(true);
    }
  }, [token]);
  useEffect(() => {
    if (!token) return;
    let live = true;
    connectors(token, { operation: 'status' }).then(
      (next) => live && setStatus(next),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [token]);
  return { token, status, setStatus, refresh, failed };
}

export type ConnectorsState = ReturnType<typeof useConnectorsStatus>;
