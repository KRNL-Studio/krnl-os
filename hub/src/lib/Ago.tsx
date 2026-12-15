import { formatDistanceStrict } from 'date-fns';
import { useMinute } from './useMinute';

/**
 * "3 minutes ago", aged once a minute while it shows. Written in place with `formatDistanceToNowStrict`, the words
 * kept the time of the last render, so a page left open said "1 minute ago" for an hour. A time a moment ahead of the
 * shared clock (written since its last tick) reads as now rather than "in 20 seconds".
 */
export function Ago({ at }: { at: number }) {
  const now = useMinute();
  return formatDistanceStrict(at, Math.max(at, now), { addSuffix: true });
}
