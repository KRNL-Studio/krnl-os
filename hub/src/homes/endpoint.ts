/* The address of a remote home. Only a core's origin is kept: https, or plain http on this machine's own
   loopback for testing a core started by hand. Credentials, paths, queries and fragments are refused rather
   than dropped, so what is saved is exactly what the person meant. */

export type EndpointCheck = { ok: true; url: string } | { ok: false; error: string };

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export const isLoopbackHost = (hostname: string) => LOOPBACK.has(hostname.toLowerCase());

export function normalizeEndpoint(input: string): EndpointCheck {
  const text = input.trim();
  if (!text) return { ok: false, error: 'Enter the server address.' };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return { ok: false, error: 'Start the address with https://.' };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, error: 'This is not a valid address.' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return { ok: false, error: 'Use an https:// address.' };
  if (!url.hostname) return { ok: false, error: 'The address has no host.' };
  if (url.username || url.password || /^[a-z]+:\/\/[^/?#]*@/i.test(text))
    return { ok: false, error: 'Leave the user name and password out of the address. Put the token in its own field.' };
  if (url.search || text.includes('?'))
    return { ok: false, error: 'Remove the query (the part after ?) from the address.' };
  if (url.hash || text.includes('#')) return { ok: false, error: 'Remove the part after # from the address.' };
  if (url.pathname.replace(/\/+$/, '') !== '')
    return { ok: false, error: "Use the server's address only, with no path after it." };
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname))
    return {
      ok: false,
      error: 'Use https:// for a remote server. Plain http:// is allowed only for 127.0.0.1, localhost or [::1].',
    };
  // The origin has no trailing slash and no default port.
  return { ok: true, url: url.origin };
}
