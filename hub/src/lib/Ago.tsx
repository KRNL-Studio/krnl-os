import { ago } from './dates';
import { useMinute } from './useMinute';

/**
 * "3 minutes ago", aged once a minute while it shows, and "just now" under a minute. Written in place with
 * `formatDistanceToNowStrict`, the words kept the time of the last render, so a page left open said "1 minute ago"
 * for an hour. A time a moment ahead of the shared clock (written since its last tick) reads as just now.
 */
export function Ago({ at }: { at: number }) {
  const now = useMinute();
  // Never ahead: an event shows only once it has happened, so a time past the shared clock's last tick (written
  // since, or on a server whose clock runs ahead) is just now, not "in 1 minute". `ago` keeps the future for expiries.
  return ago(at, Math.max(at, now));
}
