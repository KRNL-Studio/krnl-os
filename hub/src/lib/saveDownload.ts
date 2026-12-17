/* Saving a file the page made itself: a board as PNG or PDF, a workspace, database or document export, a draft
   rescued from the editor. Every such download goes through `saveDownload`.

   A browser downloads it from an `<a download>` link, as always, and cannot say whether it was saved. The desktop
   app's window saves nothing itself (krnl-desktop main.rs), so there the page hands the bytes to the app in parts
   (krnl-desktop page_file.rs). The app saves them in the Downloads folder under a safe name, adding " (2)" when the
   name is taken as it does for attachments, and answers with the name it used or why it could not. So the page says
   a file is saved only once it is, and says why when it is not. */

import { nativeBridge, nativeError, toBase64 } from '@/homes/native';
import { errorText } from '@/lib/errors';

/** The bytes in one part sent to the app: well under its 8 MiB limit, so a large export never crosses at once. */
export const PART_BYTES = 4 * 1024 * 1024;

/** What is said when the desktop window has no way to reach the app. */
export const NO_APP = 'KRNL OS could not save this file. Restart the app and try again.';

/** Where a file went: handed to the browser to download, or saved by the desktop app under `name`. */
export type Saved = { where: 'browser'; name: string } | { where: 'desktop'; name: string };

/** The desktop app could not save a file. Its message says why, in words for the person. */
export class SaveFailed extends Error {
  override name = 'SaveFailed';
}

/** What to tell the person about `error`: why a save failed, or `fallback`'s words for anything else. */
export function saveProblem(error: unknown, fallback: (error: unknown) => string = errorText): string {
  return error instanceof SaveFailed ? error.message : fallback(error);
}

const inDesktop = () => typeof window !== 'undefined' && '__KRNL_LOCAL__' in window;

/** Save `blob` as `name`. Throws a `SaveFailed` that says why, in words for the person, when the desktop app could not
 *  save it. */
export async function saveDownload(blob: Blob, name: string): Promise<Saved> {
  if (inDesktop()) return { where: 'desktop', name: await saveInApp(blob, name) };
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // The browser needs the address a moment longer than the click.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return { where: 'browser', name };
}

async function saveInApp(blob: Blob, name: string): Promise<string> {
  const bridge = nativeBridge();
  if (!bridge) throw new SaveFailed(NO_APP);
  let id: number;
  try {
    id = await bridge.invoke<number>('save_page_file_begin', { name, size: blob.size });
  } catch (error) {
    throw new SaveFailed(nativeError(error));
  }
  try {
    for (let at = 0; at < blob.size; at += PART_BYTES) {
      const part = new Uint8Array(await blob.slice(at, at + PART_BYTES).arrayBuffer());
      await bridge.invoke('save_page_file_write', { id, part: toBase64(part) });
    }
    return await bridge.invoke<string>('save_page_file_finish', { id });
  } catch (error) {
    // Nothing is left behind: the app removes what it had written.
    void bridge.invoke('save_page_file_cancel', { id }).catch(() => undefined);
    throw new SaveFailed(nativeError(error));
  }
}

/** What to say once a file is saved: "Downloaded …" in a browser, where it is left to the browser, and where the
 *  file went in the desktop app. */
export function savedText(saved: Saved): string {
  return saved.where === 'desktop'
    ? `Saved ${saved.name || 'the file'} to your Downloads folder`
    : `Downloaded ${saved.name}`;
}
