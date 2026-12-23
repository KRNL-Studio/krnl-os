/**
 * What the slash menu shows for what was typed, best first: Enter takes the first one, and "ta" is Table, not Divider
 * (whose other name is "horizontal rule"). A group stays together, where its best match puts it.
 */
export function slashMatch<T extends { title: string; group?: string; aliases?: readonly string[] }>(items: readonly T[], typed: string): T[] {
  const query = typed.trim().toLowerCase();
  const fit = ({ title, aliases = [] }: T) => {
    const name = title.toLowerCase();
    if (name.startsWith(query)) return 0;
    const words = [name, ...aliases.map((alias) => alias.toLowerCase())];
    if (words.some((word) => word.startsWith(query) || word.includes(` ${query}`))) return 1;
    return words.some((word) => word.includes(query)) ? 2 : 3;
  };
  const found = items.map((item) => ({ item, fit: fit(item) })).filter((row) => row.fit < 3);
  const group = new Map<string | undefined, number>();
  for (const row of found) group.set(row.item.group, Math.min(row.fit, group.get(row.item.group) ?? 3));
  const order = [...new Set(found.map((row) => row.item.group))].sort((a, b) => group.get(a)! - group.get(b)!);
  return order.flatMap((name) => found.filter((row) => row.item.group === name).sort((a, b) => a.fit - b.fit).map((row) => row.item));
}
