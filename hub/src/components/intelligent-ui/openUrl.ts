import { isSafeUrl } from './schema';

/**
 * Opens an in-app path in place and any other link in a new tab, without handing it this window. A link the
 * schema would refuse opens nothing: `//evil.example` starts with a slash too, and in place it would take this
 * window to another site.
 */
export function openUrl(url: string) {
  if (!isSafeUrl(url)) return;
  if (url.startsWith('/')) window.location.assign(url);
  else window.open(url, '_blank', 'noopener,noreferrer');
}
