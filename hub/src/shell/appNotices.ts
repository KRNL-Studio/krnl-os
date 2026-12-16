/* Words from the desktop app's native side for the person in this window (krnl-desktop notice.rs): something they
   did that the app could not do and the page cannot see, such as a link held back because too many are opening.
   The app sends the page a `krnl-app-notice` event with the words, and they show as an error toast (spec 3.17). */

import { toast } from 'sonner';

/** The event the app sends (krnl-desktop notice.rs `EVENT`). */
export const APP_NOTICE = 'krnl-app-notice';

/** Show the app's notices as toasts until the returned function is called. */
export function listenForAppNotices(target: Window = window): () => void {
  const heard = (event: Event) => {
    const detail: unknown = (event as CustomEvent<unknown>).detail;
    if (!detail || typeof detail !== 'object') return;
    const { kind, text } = detail as { kind?: unknown; text?: unknown };
    if (kind === 'error' && typeof text === 'string' && text.trim()) toast.error(text);
  };
  target.addEventListener(APP_NOTICE, heard);
  return () => target.removeEventListener(APP_NOTICE, heard);
}
