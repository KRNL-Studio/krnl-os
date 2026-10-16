/** A tab opened before a deploy still asks for the old hashed files, which no longer exist, so
 *  opening a page that has not loaded yet fails. The fix is a reload, once. */

const KEY = 'atlas.chunkReload';

export const isChunkError = (e: unknown) =>
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(
    e instanceof Error ? e.message : String(e),
  );

/** Reload now, unless we already did in the last minute (then the files really are missing). */
export function reloadForUpdate(): boolean {
  try {
    const last = Number(sessionStorage.getItem(KEY) ?? 0);
    if (Date.now() - last < 60_000) return false;
    sessionStorage.setItem(KEY, String(Date.now()));
  } catch {
    return false;
  }
  showUpdating();
  window.location.reload();
  return true;
}

function showUpdating() {
  if (document.getElementById('atlas-updating')) return;
  const el = document.createElement('div');
  el.id = 'atlas-updating';
  el.setAttribute('role', 'status');
  el.textContent = 'KRNL OS was updated. Reloading…';
  el.style.cssText =
    'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:var(--background,#fbf8f3);color:var(--foreground,#17141f);font:500 15px system-ui,sans-serif';
  document.body.appendChild(el);
}

/** Catch every failed chunk, wherever it was asked for: Vite's preload helper, React.lazy, a bare import(). */
export function installChunkReload() {
  window.addEventListener('vite:preloadError', (e) => {
    e.preventDefault();
    reloadForUpdate();
  });
  window.addEventListener('unhandledrejection', (e) => {
    if (isChunkError(e.reason) && reloadForUpdate()) e.preventDefault();
  });
}
