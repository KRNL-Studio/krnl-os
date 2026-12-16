/** What the not-answering bar says: the app on this computer, or a server somewhere else. Its own module, so the
 *  page's first script (src/lib/chunkReload.ts) can say it without loading the app. */
export function notAnsweringText(locality: 'local' | 'hosted'): string {
  return locality === 'local'
    ? 'KRNL OS on this computer is not running, or is still starting.'
    : 'Cannot reach the server.';
}
