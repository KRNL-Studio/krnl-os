import type { TodayDay, TodayMoment } from '../../shared/api';

/* One day on the strip. This file is the arithmetic: where a time is, how high the day stands there, and what had happened by then. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The core counts by the quarter of an hour. */
const QUARTER = 15 * MINUTE;
/** The strip starts at six, as most days do, or earlier when something did or it is not six yet. */
const MORNING = 6;

const at = (day: number, hour: number) => {
  const d = new Date(day);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour).getTime();
};

/** The part of the day the strip shows. */
export function spanOf({ startsAt, endsAt, buckets }: TodayDay, now: number): { from: number; to: number } {
  const first = Math.min(buckets.find((b) => b.count)?.at ?? endsAt, now < startsAt ? endsAt : now);
  let from = at(startsAt, MORNING);
  for (let hour = MORNING - 3; first < from && hour >= 0; hour -= 3) from = at(startsAt, hour);
  return { from: Math.max(from, startsAt), to: endsAt };
}

/** The hours written under the strip, every `step` hours. */
export function hoursOf({ from, to }: { from: number; to: number }, step: number): number[] {
  const out: number[] = [];
  for (let hour = new Date(from).getHours(); hour < 24; hour += step) {
    const time = at(from, hour);
    if (time >= from && time < to) out.push(time);
  }
  return out;
}

/** How much a quarter of an hour adds. A hundred small edits are not a hundred times one decision. */
const weigh = Math.sqrt;
/** A day needs this much in one place before the strip stands at its full height, so one thing does not look like a storm. */
const BUSY = 3.4;

/** How high the day stands at a time, from 0 to 1: what happened then, and a little of what happened around it. */
export function heights({ buckets }: TodayDay): (time: number) => number {
  const busy = buckets.filter((b) => b.count).map((b) => ({ at: b.at + QUARTER / 2, high: weigh(b.count) }));
  const level = (time: number) => {
    let sum = 0;
    for (const b of busy) {
      const away = (time - b.at) / HOUR;
      if (away > -1.2 && away < 1.2) sum += b.high * Math.exp(-(away * away) / 0.13);
    }
    return sum;
  };
  const top = Math.max(BUSY, ...busy.map((b) => level(b.at)));
  return (time) => level(time) / top;
}

/** The last thing that had happened by then, or nothing. A moment under the hand counts as here. */
export const momentAt = (moments: TodayMoment[], time: number, slack = MINUTE): TodayMoment | undefined => moments.find((m) => m.at <= time + slack);

/** The moment before or after a time, for the arrow keys. */
export function stepFrom(moments: TodayMoment[], time: number, by: 1 | -1): TodayMoment | undefined {
  return by < 0 ? moments.find((m) => m.at < time - 1000) : moments.filter((m) => m.at > time + 1000).pop();
}

/** When the quarter a time is in began. */
export const quarterOf = ({ startsAt }: TodayDay, time: number) => startsAt + Math.floor((time - startsAt) / QUARTER) * QUARTER;

/** How much had happened when this quarter began. It says something true about a time before the first moment we have. */
export const countBy = (day: TodayDay, time: number) => day.buckets.reduce((sum, b) => sum + (b.at < quarterOf(day, time) ? b.count : 0), 0);

export { dateBack } from '@/lib/dates';

/** The furthest back the core looks. */
export const DAYS_KEPT = 399;
