/* Opening a file the core serves: an attachment, or a file block's download. A browser opens it in a new tab.
   The desktop app's webview makes no new windows, so there window.open gave nothing and the file never opened
   (v0.1.0 release check 6). In the desktop the page asks the app to save the core's own signed link instead
   (krnl-desktop save_file.rs): it reads the file, saves it in Downloads, shows it in the file manager, and
   answers with the name it saved under or why it would not. The window never leaves the core.
   Only the callers below go this way: `window.open` itself is left alone for every other link. */

import { ConvexError } from 'convex/values';
import { nativeBridge, nativeError } from '@/homes/native';
import { errorText, readableError } from '@/lib/errors';
import { wholePicture } from '@/lib/pictures';

const STORAGE = '/api/storage/';

const inDesktop = () => typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;

/** What the desktop says of a file it cannot save: one on another origin, such as a remote home's. */
export const NOT_A_LOCAL_FILE = 'The app can only open files kept on this computer. Open this one in a browser.';

/** `link` as a signed file link of this core, or null: the page's own origin, one path segment under
 *  `/api/storage/`, and a query of exactly one `storageId` and one `token`. The desktop's download hook checks
 *  the same shape (save_file.rs `is_core_file`). */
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

/** A link a browser tab may be sent to: a web address, or a `blob:` link (a file block's file still uploading).
 *  The desktop never takes a `blob:` link: it saves only a core file. */
function webLink(link: string): string | null {
  try {
    const url = new URL(link, window.location.href);
    return ['https:', 'http:', 'blob:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** What opening a file did: opened in a new tab, saved to the desktop's Downloads folder under `name`, or
 *  blocked by the browser's pop-up rule. */
export type FileOpened = { outcome: 'opened' } | { outcome: 'saved'; name: string } | { outcome: 'blocked' };

/** Open the file whose link `resolveLink` gives. Call it straight from the click, before anything awaits: a browser
 *  only opens the tab while the click still counts, so it opens an empty one first. Throws what `resolveLink` throws,
 *  and in the desktop `NOT_A_LOCAL_FILE` for a link that is not the core's own, or the reason the app gave for
 *  not saving it. */
export async function openFile(resolveLink: () => Promise<string>): Promise<FileOpened> {
  // The file itself, not the copy a page shows of it.
  const resolve = async () => wholePicture(await resolveLink());
  if (inDesktop()) {
    const url = coreFileUrl(await resolve());
    if (!url) throw new Error(NOT_A_LOCAL_FILE);
    const bridge = nativeBridge();
    if (!bridge) throw new Error(NOT_A_LOCAL_FILE);
    try {
      // The app reads the link, saves the file and answers with the name it saved under (save_file.rs).
      const name = await bridge.invoke<string>('save_core_file', { link: url.href });
      return { outcome: 'saved', name };
    } catch (error) {
      throw new Error(nativeError(error));
    }
  }
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  try {
    // The tab is the page's own origin until it moves, so only a web address goes into it.
    const link = webLink(await resolve());
    if (!link) throw new Error(NOT_A_FILE_LINK);
    if (!tab) return { outcome: 'blocked' };
    tab.location.href = link;
    return { outcome: 'opened' };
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
    if (opened.outcome === 'saved') say.info(savedMessage(opened.name));
    if (opened.outcome === 'blocked')
      say.error('Your browser blocked the file window. Allow pop-ups for KRNL OS and open the file again.');
  } catch (error) {
    // A refusal from the core is a ConvexError, whose message is raw JSON: read its words instead.
    say.error(readableError(error, (e) => (e instanceof ConvexError ? errorText(e) : 'This file could not be opened.')));
  }
}

/** What is said once the desktop has saved a file. */
export function savedMessage(name: string): string {
  return name ? `Saved ${name} to your Downloads folder.` : 'Saved the file to your Downloads folder.';
}
