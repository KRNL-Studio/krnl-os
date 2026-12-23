export const NOT_LOADED = 'This page could not load. Reload to open it';

/** A missing file alone cannot tell us whether there was an update. */
export function chunkLine(reloading: boolean, online: boolean, answering: boolean, away = false): { text: string; reload: boolean } {
  if (!online) return { text: reloading ? 'You are offline. This page opens once you reconnect' : 'You are offline. Reload once you reconnect', reload: false };
  if (reloading) return { text: 'This page opens once KRNL OS answers again', reload: answering };
  if (!answering) return { text: 'KRNL OS is not answering. Reload once it is back', reload: false };
  if (away) return { text: 'This page did not load while you were offline. Reload to open it', reload: true };
  return { text: NOT_LOADED, reload: true };
}
