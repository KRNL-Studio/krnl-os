import { weekLabel } from '@/lib/dates';

export { weekLabel };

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
