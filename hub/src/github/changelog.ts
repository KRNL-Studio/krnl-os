import { format, startOfWeek } from 'date-fns';

/** Weeks start on Monday, as they do in the UK. */
const monday = (t: number) => startOfWeek(t, { weekStartsOn: 1 }).getTime();

/** The changelog's group for a time: "This week", "Last week", then "Week of 3 Nov" (with the year when it is not
 *  this year's). */
export function weekLabel(at: number, now = Date.now()) {
  const week = monday(at);
  const thisWeek = monday(now);
  if (week >= thisWeek) return 'This week';
  if (week === monday(thisWeek - 1)) return 'Last week';
  const sameYear = new Date(week).getFullYear() === new Date(now).getFullYear();
  return `Week of ${format(week, sameYear ? 'd MMM' : 'd MMM yyyy')}`;
}

/** Releases in week groups, in the order they came (newest first from the server). */
export function byWeek<T extends { publishedAt: number }>(items: T[], now = Date.now()) {
  const groups: { label: string; items: T[] }[] = [];
  for (const item of items) {
    const label = weekLabel(item.publishedAt, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}
