/* Opening a file the core serves: an attachment, or a file block's download. A browser opens it in a new tab.
   The desktop app's webview makes no new windows, so there window.open gave nothing and the file never opened
   (v0.1.0 release check 6). In the desktop the page asks the webview to download the core's own signed link
   instead: the app saves it to Downloads and shows it in the file manager (krnl-desktop file_downloads.rs),
   and refuses any other download. A download is not a navigation, so the window never leaves the core.
   Only the callers below go this way: `window.open` itself is left alone for every other link. */

const STORAGE = '/api/storage/';

const inDesktop = () => typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;

/** What the desktop says of a file it cannot save: one on another origin, such as a remote home's. */
export const NOT_A_LOCAL_FILE = 'The app can only open files kept on this computer. Open this one in a browser.';

/** `link` as a signed file link of this core, or null: the page's own origin, one path segment under
 *  `/api/storage/`, and a query of exactly one `storageId` and one `token`. The desktop's download hook checks
 *  the same shape (file_downloads.rs `is_core_file`). */
export function coreFileUrl(link: string): URL | null {
  let url: URL;
  try {
    url = new URL(link, window.location.href);
  } catch {
    return null;
  }
  const own = url.origin === window.location.origin && !url.username && !url.password && !url.hash;
  const rest = url.pathname.startsWith(STORAGE) ? url.pathname.slice(STORAGE.length) : '';
  const keys = [...url.searchParams.keys()];
  const one = (key: string) => url.searchParams.getAll(key).length === 1 && !!url.searchParams.get(key);
  const signed = keys.length === 2 && one('storageId') && one('token');
  return own && rest && !rest.includes('/') && signed ? url : null;
}

/** What is said of a file link that is not a web address (a `javascript:` or `data:` link in a file block). */
export const NOT_A_FILE_LINK = 'This file link cannot be opened.';

function webLink(link: string): string | null {
  try {
    const url = new URL(link, window.location.href);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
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
    // The tab is the page's own origin until it moves, so only a web address goes into it.
    const link = webLink(await resolve());
    if (!link) throw new Error(NOT_A_FILE_LINK);
    if (!tab) return 'blocked';
    tab.location.href = link;
    return 'opened';
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** How a caller says what happened. */
export type Say = { info: (message: string) => void; error: (message: string) => void };

/** The editor's file block download button (src/docs/FileOpenButton.tsx): its link, resolved as the editor
 *  resolves it (`atlas://file/...` to a signed link), opened by `openFile`, and the outcome said. */
export async function openFileBlock(link: string, resolve: ((url: string) => Promise<string>) | undefined, say: Say) {
  try {
    const opened = await openFile(async () => (resolve ? resolve(link) : link));
    if (opened === 'saved') say.info('Saving the file to your Downloads folder.');
    if (opened === 'blocked')
      say.error('Your browser blocked the file window. Allow pop-ups for KRNL OS and open the file again.');
  } catch (error) {
    say.error(error instanceof Error && error.message ? error.message : 'This file could not be opened.');
  }
}
