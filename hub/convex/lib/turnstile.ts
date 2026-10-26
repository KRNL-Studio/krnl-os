/** Cloudflare Turnstile for public forms. Both keys set turns it on; neither set leaves forms as they were. */
export type Challenge = { siteKey: string; secret: string };

export const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** The field Turnstile adds to the form when the person passes. */
export const TURNSTILE_FIELD = 'cf-turnstile-response';

/** `null` when Turnstile is off. `'incomplete'` when only one key is set: the form then refuses answers
 *  rather than quietly running without the check. */
export function challenge(): Challenge | 'incomplete' | null {
  const siteKey = process.env.TURNSTILE_SITE_KEY?.trim();
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!siteKey && !secret) return null;
  return siteKey && secret ? { siteKey, secret } : 'incomplete';
}

/** `unavailable` is Cloudflare not answering. It is never taken as a pass. */
export async function verdict(secret: string, response: string): Promise<'passed' | 'failed' | 'unavailable'> {
  try {
    const res = await fetch(SITEVERIFY, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return 'unavailable';
    const body = (await res.json()) as { 'success'?: unknown; 'error-codes'?: unknown };
    if (body.success === true) return 'passed';
    // Cloudflare's own codes (invalid-input-response, timeout-or-duplicate and so on), never the token or the secret.
    const codes = Array.isArray(body['error-codes'])
      ? body['error-codes'].filter((c): c is string => typeof c === 'string').map((c) => c.slice(0, 40)).slice(0, 5)
      : [];
    // A secret Cloudflare does not accept is ours to fix, not the visitor's, so they are not told to try again (KOB-40).
    if (codes.some((c) => c.endsWith('-secret'))) {
      console.error('[turnstile] Cloudflare does not accept TURNSTILE_SECRET_KEY', { codes });
      return 'unavailable';
    }
    if (codes.includes('internal-error')) return 'unavailable';
    console.warn('[turnstile] the check did not pass', { codes });
    return 'failed';
  } catch {
    return 'unavailable';
  }
}
