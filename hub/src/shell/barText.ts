export function notAnsweringText(locality: 'local' | 'hosted'): string {
  return locality === 'local'
    ? 'KRNL OS on this computer is not running, or is still starting.'
    : 'Cannot reach the server.';
}

/** Whole seconds until `at`, never below 1: the bar shows while the wait runs, and the client asks again at `at`. */
export function secondsUntil(at: number, now: number): number {
  return Math.max(1, Math.ceil((at - now) / 1000));
}

/** What the bar says while the server refuses this account for too many requests. */
export function rateLimitedText(seconds: number): string {
  return `Too many requests. Trying again in ${seconds} s.`;
}

/** What a screen reader hears of the wait, once: the time it ends, which stays true, rather than a count that does
 *  not. */
export function rateLimitedSpoken(at: number): string {
  const time = new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  return `Too many requests. Trying again at ${time}.`;
}
