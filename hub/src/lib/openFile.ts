/* Opening a file the core serves: an attachment, or a file block's download. A browser opens it in a new tab.
   The desktop app's webview makes no new windows, so there window.open gave nothing and the file never opened
   (v0.1.0 release check 6). In the desktop the page asks the webview to download the core's own signed link
   instead: the app saves it to Downloads and shows it in the file manager (krnl-desktop file_downloads.rs),
   and refuses any other download. A download is not a navigation, so the window never leaves the core. */

const STORAGE = '/api/storage/';

const inDesktop = () => typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;

/** What the desktop says of a file it cannot save: one on another origin, such as a remote home's. */
export const NOT_A_LOCAL_FILE = 'The app can only open files kept on this computer. Open this one in a browser.';

/** `link` as a file this core serves (the page's own origin, a path under `/api/storage/`), or null. */
export function coreFileUrl(link: string): URL | null {
  let url: URL;
  try {
    url = new URL(link, window.location.href);
  } catch {
    return null;
  }
  const own = url.origin === window.location.origin && !url.username && !url.password;
  return own && url.pathname.length > STORAGE.length && url.pathname.startsWith(STORAGE) ? url : null;
}

/** Ask the webview to download a core file. The server names it (Content-Disposition). */
function save(url: URL) {
  const link = document.createElement('a');
  link.href = url.href;
  link.download = '';
  link.rel = 'noopener';
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
}

/** `opened` in a new tab, `saved` to the desktop's Downloads folder, or `blocked` by the browser's pop-up rule. */
export type FileOpened = 'opened' | 'saved' | 'blocked';

/** Open the file whose link `resolve` gives. Call it straight from the click, before anything awaits: a browser
 *  only opens the tab while the click still counts, so it opens an empty one first. Throws what `resolve` throws,
 *  and in the desktop `NOT_A_LOCAL_FILE` for a link that is not the core's own. */
export async function openFile(resolve: () => Promise<string>): Promise<FileOpened> {
  if (inDesktop()) {
    const url = coreFileUrl(await resolve());
    if (!url) throw new Error(NOT_A_LOCAL_FILE);
    save(url);
    return 'saved';
  }
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  try {
    const link = await resolve();
    if (!tab) return 'blocked';
    tab.location.href = link;
    return 'opened';
  } catch (error) {
    tab?.close();
    throw error;
  }
}

let installed = false;

/** In the desktop, a `window.open` of a core file saves it as `openFile` does. The editor's file block calls
 *  `window.open` itself (BlockNote's download button), which the webview would drop. Anything else goes to the
 *  webview's own `window.open` as before. */
export function installDesktopFileOpener() {
  if (!inDesktop() || installed) return;
  installed = true;
  const original = window.open.bind(window);
  window.open = (url?: string | URL, target?: string, features?: string) => {
    const file = url === undefined ? null : coreFileUrl(String(url));
    if (file) {
      save(file);
      return null;
    }
    return original(url, target, features);
  };
}
