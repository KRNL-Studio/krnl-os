/* Whether this page's own address answers: the first script (src/main.tsx) and the last error screen ask it
   before they say the home is away. */

/** A probe that hangs is an answer too: no answer. */
const PROBE_TIMEOUT_MS = 5_000;

/** Whether this page's own address answers. A 5xx is a proxy or a server still starting, so not yet. */
export async function pageAnswers(): Promise<boolean> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(window.location.href, { method: 'HEAD', cache: 'no-store', signal: stop.signal });
    return res.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
