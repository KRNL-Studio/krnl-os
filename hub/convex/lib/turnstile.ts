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

/** The codes Cloudflare documents for Siteverify. Only these are logged: anything else it sends is counted, never
 *  copied, so an answer that echoes the token or the secret leaves no trace of either in the log. */
const CODES = new Set([
  'missing-input-secret',
  'invalid-input-secret',
  'missing-input-response',
  'invalid-input-response',
  'bad-request',
  'timeout-or-duplicate',
  'internal-error',
]);

/** Why Cloudflare said no, safe to log: the documented codes it gave, and how many other things it sent. */
function reasons(sent: unknown) {
  const all = Array.isArray(sent) ? sent : [];
  const known = all.filter((c): c is string => typeof c === 'string' && CODES.has(c));
  return { codes: [...new Set(known)], others: all.length - known.length };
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
    if (!res.ok) {
      console.warn('[turnstile] Cloudflare could not run the check', { status: res.status });
      return 'unavailable';
    }
    const body = (await res.json()) as { 'success'?: unknown; 'error-codes'?: unknown };
    if (body.success === true) return 'passed';
    // Every code is read in full to decide, whatever is logged.
    const why = reasons(body['error-codes']);
    // A secret Cloudflare does not accept is ours to fix, not the visitor's, so they are not told to try again (KOB-40).
    if (why.codes.some((c) => c.endsWith('-secret'))) {
      console.error('[turnstile] Cloudflare does not accept TURNSTILE_SECRET_KEY', why);
      return 'unavailable';
    }
    if (why.codes.includes('internal-error')) {
      console.warn('[turnstile] Cloudflare could not run the check', why);
      return 'unavailable';
    }
    console.warn('[turnstile] the check did not pass', why);
    return 'failed';
  } catch (e) {
    // The kind of failure only: an error's message could carry what was sent.
    console.warn('[turnstile] Cloudflare could not run the check', { why: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'unreachable or unreadable' });
    return 'unavailable';
  }
}
