import { displayValue, type DatabaseRow, type Property } from '../../shared/databases';
import { formatDistanceToNow } from 'date-fns';
export function gridLabels(members: { id: string; name: string }[]) {
  const names = new Map(members.map((m) => [m.id, m.name]));
  const cache = new WeakMap<DatabaseRow, Map<Property, string>>();
  return (row: DatabaseRow, p: Property) => {
    const value = row.values[p.id];
    if (p.type === 'date' && p.settings?.relative && value && typeof value === 'object' && !Array.isArray(value))
      return formatDistanceToNow(new Date(value.start), { addSuffix: true });
    const cells = cache.get(row) ?? new Map<Property, string>();
    cache.set(row, cells);
    if (!cells.has(p)) {
      const text = ['person', 'created_by', 'edited_by'].includes(p.type)
        ? (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
            .map((id) => names.get(id) ?? 'Member')
            .join(', ')
        : ['created_time', 'edited_time'].includes(p.type) && typeof value === 'number'
          ? new Date(value).toLocaleString()
          : p.type === 'files'
            ? Array.isArray(value) && value.length
              ? `${value.length} file${value.length === 1 ? '' : 's'}`
              : 'Attach files'
            : displayValue(value, p);
      cells.set(
        p,
        p.type === 'text'
          ? text
              .replace(/<@([a-z0-9]+)>/g, (_, id: string) => `@${names.get(id) ?? 'someone'}`)
              .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
              .replace(/[*_`]/g, '')
          : text,
      );
    }
    return cells.get(p)!;
  };
}

export function gridTextParts(text: string, members: { id: string; name: string }[]) {
  const pattern = /\[[^\]]+\]\([^)]+\)|<@[a-z0-9]+>|\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*]+\*|_[^_]+_/g;
  const out: { text: string; style: 'plain' | 'bold' | 'italic' | 'code' | 'link' | 'mention' }[] = [];
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > cursor) out.push({ text: text.slice(cursor, match.index), style: 'plain' });
    const token = match[0];
    if (token.startsWith('[')) out.push({ text: token.slice(1, token.indexOf(']')), style: 'link' });
    else if (token.startsWith('<@'))
      out.push({ text: `@${members.find((m) => m.id === token.slice(2, -1))?.name ?? 'someone'}`, style: 'mention' });
    else if (token.startsWith('**') || token.startsWith('__')) out.push({ text: token.slice(2, -2), style: 'bold' });
    else out.push({ text: token.slice(1, -1), style: token.startsWith('`') ? 'code' : 'italic' });
    cursor = match.index + token.length;
  }
  if (cursor < text.length) out.push({ text: text.slice(cursor), style: 'plain' });
  return out;
}
