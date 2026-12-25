/* Whether each home answers, for the dot beside it in the switcher. Local is this machine's core, so it is
   up whenever the app is. A remote home is asked at `/healthz` when the switcher shows it, every minute
   after while the page is visible, and as a menu of them opens. */
import { useEffect, useState } from 'react';
import type { NativeBridge } from './native';
import { testConnection } from './probe';
import { isRemote, type WorkspaceHome } from './types';

export type HomeStatus = 'online' | 'offline' | 'checking';

const EVERY_MS = 60_000;
/** Homes asked at once, across every switcher on the page: a long list never has more tests out than this. */
export const STATUS_CHECKS_AT_ONCE = 2;

let running = 0;
const waiting: (() => void)[] = [];

/** Run `work` when one of the `STATUS_CHECKS_AT_ONCE` places is free. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running < STATUS_CHECKS_AT_ONCE) running++;
  else await new Promise<void>((go) => waiting.push(go));
  try {
    return await work();
  } finally {
    // The place passes straight to the next in line, or is given back.
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

export function useHomeStatuses(
  homes: readonly WorkspaceHome[],
  bridge: NativeBridge | null,
  opened = false,
): Record<string, HomeStatus> {
  const [statuses, setStatuses] = useState<Record<string, HomeStatus>>({});
  const key = homes.map((h) => `${h.id}|${h.endpointUrl}`).join(',');
  useEffect(() => {
    let live = true;
    const remotes = homes.filter(isRemote);
    // A home still being asked is not asked again.
    const asking = new Set<string>();
    const check = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      for (const home of remotes) {
        if (asking.has(home.id)) continue;
        asking.add(home.id);
        void inTurn(async () => (live ? testConnection({ endpointUrl: home.endpointUrl }, { bridge }) : null))
          .then((r) => {
            if (live && r) setStatuses((s) => ({ ...s, [home.id]: r.ok ? 'online' : 'offline' }));
          })
          .finally(() => asking.delete(home.id));
      }
    };
    check();
    const timer = setInterval(check, EVERY_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key, bridge, opened]); // eslint-disable-line react-hooks/exhaustive-deps -- `key` names the homes asked, and `opened` asks them again
  const out: Record<string, HomeStatus> = {};
  for (const h of homes) out[h.id] = isRemote(h) ? (statuses[h.id] ?? 'checking') : 'online';
  return out;
}

export const STATUS_LABEL: Record<HomeStatus, string> = {
  online: 'Connected',
  offline: 'Not reachable',
  checking: 'Checking',
};
