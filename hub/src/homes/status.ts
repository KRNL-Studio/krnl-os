/* Whether each home answers, for the dot beside it in the switcher. Local is this machine's core, so it is
   up whenever the app is. A remote home is asked at `/healthz` when the switcher shows it and every minute
   after, while the page is visible. */
import { useEffect, useState } from 'react';
import type { NativeBridge } from './native';
import { testConnection } from './probe';
import { isRemote, type WorkspaceHome } from './types';

export type HomeStatus = 'online' | 'offline' | 'checking';

const EVERY_MS = 60_000;

export function useHomeStatuses(
  homes: readonly WorkspaceHome[],
  bridge: NativeBridge | null,
): Record<string, HomeStatus> {
  const [statuses, setStatuses] = useState<Record<string, HomeStatus>>({});
  const key = homes.map((h) => `${h.id}|${h.endpointUrl}`).join(',');
  useEffect(() => {
    let live = true;
    const remotes = homes.filter(isRemote);
    const check = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      for (const home of remotes) {
        void testConnection({ endpointUrl: home.endpointUrl }, { bridge }).then((r) => {
          if (live) setStatuses((s) => ({ ...s, [home.id]: r.ok ? 'online' : 'offline' }));
        });
      }
    };
    check();
    const timer = setInterval(check, EVERY_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key, bridge]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` names the homes asked
  const out: Record<string, HomeStatus> = {};
  for (const h of homes) out[h.id] = isRemote(h) ? (statuses[h.id] ?? 'checking') : 'online';
  return out;
}

export const STATUS_LABEL: Record<HomeStatus, string> = {
  online: 'Connected',
  offline: 'Not reachable',
  checking: 'Checking',
};
