/** A backslash, whitespace or a control character. Browsers read a backslash as a slash and drop tabs and
 *  line breaks, so `/\evil.example` and `/<tab>/evil.example` would both lead to another site. */
const unsafe = (s: string) =>
  /[\\\s]/.test(s) || [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** A path on this site to go back to, or '/' when the address asked for is anything else. */
export function sameSitePath(asked: string): string {
  if (!asked.startsWith('/') || asked.startsWith('//') || unsafe(asked)) return '/';
  try {
    const here = window.location.origin;
    const u = new URL(asked, here);
    const path = u.pathname + u.search + u.hash;
    // The parser drops dot segments, so `/.//evil.example` comes out as `//evil.example`: another site again.
    return u.origin === here && !path.startsWith('//') ? path : '/';
  } catch {
    return '/';
  }
}

/** Where to come back to: ?return= on /signin, otherwise the page that asked for sign-in. */
export function returnPath(params: URLSearchParams): string {
  const asked = params.get('return');
  if (asked) return sameSitePath(asked);
  const here = window.location.pathname;
  return here === '/signin' ? '/' : here + window.location.search;
}
