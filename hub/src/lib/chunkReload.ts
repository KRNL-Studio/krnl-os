/** A tab opened before a deploy still asks for the old hashed files, which no longer exist, so
 *  opening a page that has not loaded yet fails. The fix is a reload, once. */
import { notAnsweringText } from '@/shell/notAnsweringText';

const KEY = 'atlas.chunkReload';

export const isChunkError = (e: unknown) =>
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(
    e instanceof Error ? e.message : String(e),
  );

/** Reload, unless we already did in the last minute (then the files really are missing). A file also fails
 *  when the home that serves this page does not answer (a local core stopped or still starting, a server
 *  away): a reload then lands on the browser's own error page, which never comes back by itself. So the
 *  reload waits until this page's address answers again, and happens at once after a deploy. */
export function reloadForUpdate(): boolean {
  if (waiting) return true;
  try {
    const last = Number(sessionStorage.getItem(KEY) ?? 0);
    if (Date.now() - last < 60_000) return false;
  } catch {
    return false;
  }
  waiting = true;
  void served().then((waited) => {
    try {
      sessionStorage.setItem(KEY, String(Date.now()));
    } catch {
      // It was readable a moment ago; reload all the same.
    }
    // After a wait the home was away, not updated: the reload says nothing.
    if (!waited) showUpdating();
    window.location.reload();
  });
  return true;
}

let waiting = false;

/** Ends the pause before the next try at once: Try again. */
let wake: (() => void) | null = null;

/** Settles once this page's address answers, asking again with pauses that grow to ten seconds; true when it had
 *  to wait. A 5xx is a proxy or a server still starting, so it is not an answer yet: a reload would show its page.
 *  While it waits the page says the home is not answering, with Try again, over whatever was shown (a boundary that
 *  caught the failed file, or nothing at all when the app's first file failed). */
async function served(): Promise<boolean> {
  for (let pause = 1_000, waited = false; ; waited = true) {
    try {
      const res = await fetch(window.location.href, { method: 'HEAD', cache: 'no-store' });
      if (res.status < 500) return waited;
    } catch {
      // Not answering: ask again after the pause.
    }
    showAway();
    const woken = await new Promise<boolean>((r) => {
      const timer = setTimeout(() => r(false), pause);
      wake = () => {
        clearTimeout(timer);
        r(true);
      };
    });
    wake = null;
    pause = woken ? 1_000 : Math.min(pause * 2, 10_000);
  }
}

/** The page's files come from the app on this computer in its own window, whichever home is open there. */
const locality = () => (typeof window !== 'undefined' && '__KRNL_LOCAL__' in window ? 'local' : 'hosted');

/** The not-answering line with Try again, across the window. Built without React: the app may not have loaded. */
function showAway() {
  if (document.getElementById('atlas-away')) return;
  const el = document.createElement('div');
  el.id = 'atlas-away';
  el.setAttribute('role', 'status');
  el.style.cssText =
    'position:fixed;inset:0;z-index:99999;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;padding:16px;text-align:center;background:var(--background,#ffffff);color:var(--muted-foreground,#6b6b69);font:400 var(--text-sm,13px)/1.5 Geist,system-ui,sans-serif';
  const line = document.createElement('p');
  line.style.margin = '0';
  line.textContent = notAnsweringText(locality());
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Try again';
  button.style.cssText =
    'font:500 var(--text-sm,13px)/1 Geist,system-ui,sans-serif;color:var(--foreground,#1c1c1b);background:transparent;border:0;border-radius:var(--radius-md,6px);padding:8px 12px;min-height:32px;cursor:pointer';
  button.addEventListener('click', () => wake?.());
  el.append(line, button);
  document.body.appendChild(el);
}

function showUpdating() {
  if (document.getElementById('atlas-updating')) return;
  const el = document.createElement('div');
  el.id = 'atlas-updating';
  el.setAttribute('role', 'status');
  el.textContent = 'KRNL OS was updated. Reloading…';
  el.style.cssText =
    'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;background:var(--background,#ffffff);color:var(--foreground,#1c1c1b);font:500 15px system-ui,sans-serif';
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
