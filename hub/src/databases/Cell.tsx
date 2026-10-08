import { RelationCell } from './RelationCell';
import type { DatabaseRow } from '../../shared/databases';
import { memo, useState } from 'react';
import { formatDistanceToNow } from 'date-fns';
import { Markdown } from '@/chat/Markdown';
import { automatic, displayValue, parseCell, type CellValue, type Property } from '../../shared/databases';

type Member = { id: string; name: string };
export const Cell = memo(function Cell({
  property,
  relations,
  error,
  value,
  editable,
  members,
  commit,
  open,
  upload,
}: {
  property: Property;
  error?: string;
  relations?: NonNullable<DatabaseRow['relations']>[string];
  value?: CellValue;
  editable: boolean;
  members: Member[];
  commit: (value: CellValue) => void;
  open?: () => void;
  upload?: (files: File[]) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [includeTime, setIncludeTime] = useState(false);
  const names = Object.fromEntries(members.map((m) => [m.id, m.name]));
  const begin = () => {
    if (!editable || automatic(property.type)) return;
    setDraft(displayValue(value, property));
    setIncludeTime(!!(value && typeof value === 'object' && !Array.isArray(value) && value.start.includes('T')));
    setEditing(true);
  };
  const save = () => {
    try {
      const next = parseCell(draft, property);
      commit(next);
      setEditing(false);
    } catch {
      /* Keep the editor open so the value can be corrected. */
    }
  };
  if (error)
    return (
      <span className="truncate text-destructive" title={error}>
        Error: {error}
      </span>
    );
  if (property.type === 'relation')
    return <RelationCell property={property} value={value} relations={relations} editable={editable} commit={commit} />;
  if (editing) {
    const common = {
      'autoFocus': true,
      'aria-label': property.name,
      'className': 'db-cell-input',
      'onBlur': save,
      'onKeyDown': (event: React.KeyboardEvent) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          save();
        }
        if (event.key === 'Escape') setEditing(false);
      },
    };
    if (['select', 'status', 'multi_select', 'person'].includes(property.type)) {
      const multiple = ['multi_select', 'person'].includes(property.type);
      const options =
        property.type === 'person'
          ? members
          : (property.settings?.options ?? []).map((o) => ({ id: o.id, name: o.name }));
      return (
        <select
          {...common}
          multiple={multiple}
          value={multiple ? (Array.isArray(value) ? value : []) : typeof value === 'string' ? value : ''}
          onChange={(event) => {
            commit(multiple ? [...event.target.selectedOptions].map((o) => o.value) : event.target.value || null);
            if (!multiple) setEditing(false);
          }}
          onBlur={() => setEditing(false)}
        >
          <option value="" disabled={multiple}>
            Empty
          </option>
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      );
    }
    if (property.type === 'date') {
      const date = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
      return (
        <div className="db-date-editor" onKeyDown={(e) => e.stopPropagation()}>
          <label className="flex gap-2">
            <input type="checkbox" checked={includeTime} onChange={(e) => setIncludeTime(e.target.checked)} />
            Include time
          </label>
          <label>
            Start
            <input
              autoFocus
              type={includeTime ? 'datetime-local' : 'date'}
              key={`start:${includeTime}`}
              defaultValue={includeTime ? date?.start.replace(/Z$/, '') : date?.start.slice(0, 10)}
              onBlur={(e) => {
                if (e.target.value) commit({ ...date, start: e.target.value });
              }}
            />
          </label>
          <label>
            End
            <input
              type={includeTime ? 'datetime-local' : 'date'}
              key={`end:${includeTime}`}
              defaultValue={includeTime ? date?.end?.replace(/Z$/, '') : date?.end?.slice(0, 10)}
              onBlur={(e) => {
                if (date?.start) commit({ ...date, start: date.start, end: e.target.value || undefined });
              }}
            />
          </label>
          <label>
            Time zone
            <input
              defaultValue={date?.timeZone ?? ''}
              placeholder="Asia/Kolkata"
              onBlur={(e) => {
                if (date?.start) commit({ ...date, start: date.start, timeZone: e.target.value || undefined });
              }}
            />
          </label>
          <button onClick={() => setEditing(false)}>Done</button>
        </div>
      );
    }
    return (
      <input
        {...common}
        type={
          property.type === 'number'
            ? 'text'
            : property.type === 'email'
              ? 'email'
              : property.type === 'url'
                ? 'url'
                : property.type === 'phone'
                  ? 'tel'
                  : 'text'
        }
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
    );
  }
  if (property.type === 'checkbox')
    return (
      <input
        type="checkbox"
        aria-label={property.name}
        checked={value === true}
        disabled={!editable}
        onChange={(e) => commit(e.target.checked)}
      />
    );
  if (property.type === 'files')
    return (
      <div className="flex items-center gap-2">
        <button className="truncate text-primary" onClick={open}>
          {Array.isArray(value) && value.length
            ? `${value.length} file${value.length === 1 ? '' : 's'}`
            : 'Attach files'}
        </button>
        {editable && upload && (
          <label className="cursor-pointer text-xs text-muted-foreground">
            +
            <input
              type="file"
              multiple
              className="sr-only"
              aria-label={`Upload ${property.name}`}
              onChange={(e) => {
                if (e.target.files) upload([...e.target.files]);
              }}
            />
          </label>
        )}
      </div>
    );
  if (['select', 'status', 'multi_select'].includes(property.type))
    return (
      <button className="flex max-w-full gap-1 overflow-hidden" onClick={begin} aria-label={`Edit ${property.name}`}>
        {(Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).map((id) => {
          const o = property.settings?.options?.find((o) => o.id === id);
          return (
            <span
              className="db-option"
              key={id}
              style={{
                backgroundColor: o?.color.startsWith('#')
                  ? `${o.color}25`
                  : `color-mix(in srgb, ${o?.color ?? 'gray'} 18%, transparent)`,
                color: o?.color,
              }}
            >
              {o?.name ?? id}
            </span>
          );
        })}
        {value == null && <span className="text-muted-foreground">—</span>}
      </button>
    );
  let text = displayValue(value, property);
  if (['person', 'created_by', 'edited_by'].includes(property.type))
    text = (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
      .map((id) => names[id] ?? 'Member')
      .join(', ');
  if (['created_time', 'edited_time'].includes(property.type) && typeof value === 'number')
    text = new Date(value).toLocaleString();
  if (
    property.type === 'date' &&
    property.settings?.relative &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value)
  )
    text = formatDistanceToNow(new Date(value.start), { addSuffix: true });
  const href =
    typeof value === 'string'
      ? property.type === 'url'
        ? value
        : property.type === 'email'
          ? `mailto:${value}`
          : property.type === 'phone'
            ? `tel:${value}`
            : undefined
      : undefined;
  return (
    <div className="db-cell-value" onDoubleClick={begin}>
      {property.type === 'title' ? (
        <button onClick={open} className="truncate font-medium text-left">
          {text || 'Untitled'}
        </button>
      ) : property.type === 'text' && text ? (
        <Markdown body={text} names={names} className="db-inline-text" />
      ) : href ? (
        <a
          href={href}
          target={property.type === 'url' ? '_blank' : undefined}
          rel="noreferrer"
          className="truncate text-primary"
        >
          {text}
        </a>
      ) : (
        <span className="truncate">{text}</span>
      )}
      {editable && !automatic(property.type) && (
        <button className="db-cell-edit" onClick={begin} aria-label={`Edit ${property.name}`}>
          ✎
        </button>
      )}
    </div>
  );
});
