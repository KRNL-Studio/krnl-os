/**
 * What the panel says when a page's code did not load, and whether it offers Reload. A reload that is already
 * coming (it waits until this page's address answers) needs no button. Offline or with the home away, a reload
 * would land on the browser's own error page, so there is none until both are back. Only with both back and no
 * reload coming is it an update.
 */
export function chunkLine(reloading: boolean, online: boolean, answering: boolean): { text: string; reload: boolean } {
  if (!online) return { text: reloading ? 'You are offline. This page opens once you reconnect' : 'You are offline. Reload once you reconnect', reload: false };
  if (reloading) return { text: 'This page opens once KRNL OS answers again', reload: false };
  if (!answering) return { text: 'KRNL OS is not answering. Reload once it is back', reload: false };
  return { text: 'KRNL OS was updated. Reload to get the new version', reload: true };
}
