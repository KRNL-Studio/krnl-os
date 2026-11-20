import { presentValue } from './presentation';
import { type DatabaseRow, type Property } from '../../shared/databases';
import { formatDistanceToNow } from 'date-fns';
export function gridLabels(members: { id: string; name: string }[]) {
  const names = new Map(members.map((m) => [m.id, m.name]));
  const cache = new WeakMap<DatabaseRow, Map<Property, string>>();
  return (row: DatabaseRow, p: Property) => {
    if (row.computedErrors?.[p.id]) return `Error: ${row.computedErrors[p.id]}`;
    if (p.type === 'relation') {
      const relation = row.relations?.[p.id];
      if (relation)
        return [
          ...relation.rows.map((r) => r.title),
          ...(relation.hidden ? [`${relation.hidden} restricted`] : []),
        ].join(', ');
      const value = row.values[p.id];
      const count = Array.isArray(value) ? value.length : 0;
      return count ? `${count} linked rows` : '';
    }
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
        : p.type === 'files'
          ? Array.isArray(value) && value.length
            ? `${value.length} file${value.length === 1 ? '' : 's'}`
            : 'Attach files'
          : presentValue(value, p);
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

/**
 * A relation cell's chips, laid out as RelationCell draws them: from the cell's 10 pixel padding, 6 pixels either
 * side of the text, 4 between chips. `measure` must use the chips' 12 pixel font.
 */
export function gridRelationChips(
  row: DatabaseRow,
  property: Property,
  width: number,
  measure: (text: string) => number,
  editable: boolean,
) {
  const relation = row.relations?.[property.id];
  const links = relation?.rows ?? [];
  const value = row.values[property.id];
  const count = Array.isArray(value) ? value.length : 0;
  const restricted = relation?.hidden
    ? `${relation.hidden} restricted`
    : !relation && count
      ? `${count} linked rows`
      : '';
  const edit = editable && relation?.available !== false;
  const end = width - 10 - (edit ? 24 : 0);
  const reserved = restricted ? Math.min(Math.max(0, end - 10), measure(restricted) + 16) : 0;
  const chips: {
    text: string;
    left: number;
    width: number;
    kind: 'link' | 'more' | 'restricted' | 'edit';
    href?: string;
  }[] = [];
  let left = 10;
  const append = (text: string, available: number, kind: (typeof chips)[number]['kind'], href?: string) => {
    if (available < 12) return;
    const full = text;
    let lo = 0,
      hi = text.length;
    if (measure(text) > available - 12) {
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (measure(full.slice(0, mid) + '…') <= available - 12) lo = mid;
        else hi = mid - 1;
      }
      text = full.slice(0, lo) + '…';
    }
    const size = Math.min(available, measure(text) + 12);
    chips.push({ text, left, width: size, kind, href });
    left += size + 4;
  };
  let shown = 0;
  for (const link of links.slice(0, 3)) {
    const more = links.length - shown - 1;
    const available = end - left - reserved - (more ? measure(`+${more} more`) + 16 : 0);
    if (available < 26) break;
    append(link.title, available, 'link', link.href);
    shown++;
  }
  if (shown < links.length) append(`+${links.length - shown} more`, end - left - reserved, 'more');
  if (restricted) append(restricted, Math.max(0, end - left), 'restricted');
  if (edit) chips.push({ text: '+', left: width - 26, width: 20, kind: 'edit' });
  return chips;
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
