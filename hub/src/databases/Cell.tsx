import { presentValue } from './presentation';
import { RelationCell } from './RelationCell';
import type { DatabaseRow } from '../../shared/databases';
import { memo, useState } from 'react';
import { formatDistanceToNow } from 'date-fns';
import { Markdown } from '@/chat/Markdown';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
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
  const [dateDraft, setDateDraft] = useState<Extract<CellValue, { start: string }> | null>(null);
  const names = Object.fromEntries(members.map((m) => [m.id, m.name]));
  const begin = () => {
    if (!editable || automatic(property.type)) return;
    setDraft(displayValue(value, property));
    setIncludeTime(!!(value && typeof value === 'object' && !Array.isArray(value) && value.start.includes('T')));
    setDateDraft(value && typeof value === 'object' && !Array.isArray(value) ? value : null);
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
  if (property.type === 'date' && editable) {
    const date = editing ? dateDraft : value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    const saveDate = (patch: Partial<Extract<CellValue, { start: string }>>) => {
      const next = { ...dateDraft, ...patch };
      if (next.start) {
        const complete = { ...next, start: next.start };
        setDateDraft(complete);
        commit(complete);
      }
    };
    const text =
      property.settings?.relative && date
        ? formatDistanceToNow(new Date(date.start), { addSuffix: true })
        : presentValue(value, property);
    return (
      <Popover
        open={editing}
        onOpenChange={(open) => {
          if (open) begin();
          else setEditing(false);
        }}
      >
        <PopoverTrigger className="db-cell-value text-left" aria-label={`Edit ${property.name}`} title={text}>
          <span className={`min-w-0 flex-1 truncate ${text ? '' : 'text-muted-foreground'}`}>{text || 'Empty'}</span>
          <span className="db-cell-edit" aria-hidden>
            ✎
          </span>
        </PopoverTrigger>
        <PopoverContent
          className="db-date-editor"
          align="start"
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Escape') {
              event.preventDefault();
              setEditing(false);
            }
          }}
        >
          <label className="flex gap-2 items-center">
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
                if (e.target.value) saveDate({ start: e.target.value });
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
                saveDate({ end: e.target.value || undefined });
              }}
            />
          </label>
          <label>
            Time zone
            <input
              defaultValue={date?.timeZone ?? ''}
              placeholder="Asia/Kolkata"
              onBlur={(e) => {
                saveDate({ timeZone: e.target.value || undefined });
              }}
            />
          </label>
          <button className="rounded border px-3 py-2" onClick={() => setEditing(false)}>
            Done
          </button>
        </PopoverContent>
      </Popover>
    );
  }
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
      <label className="inline-flex min-w-11 items-center">
        <input
          type="checkbox"
          aria-label={property.name}
          checked={value === true}
          disabled={!editable}
          onChange={(e) => commit(e.target.checked)}
        />
      </label>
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
      <button
        className="flex items-center max-w-full gap-1 overflow-hidden"
        onClick={begin}
        aria-label={`Edit ${property.name}`}
      >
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
                color: 'var(--foreground)',
              }}
            >
              {o?.name ?? id}
            </span>
          );
        })}
        {value == null && <span className="text-muted-foreground">—</span>}
      </button>
    );
  let text = presentValue(value, property);
  if (['person', 'created_by', 'edited_by'].includes(property.type))
    text = (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
      .map((id) => names[id] ?? 'Member')
      .join(', ');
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
    <div
      className="db-cell-value"
      title={text}
      onDoubleClick={begin}
      onClick={(event) => {
        if (
          event.currentTarget.closest('.db-property-value') &&
          !(event.target as HTMLElement).closest('a, button, input')
        )
          begin();
      }}
    >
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
        <span className={`truncate ${text ? '' : 'text-muted-foreground'}`}>{text || 'Empty'}</span>
      )}
      {editable && !automatic(property.type) && (
        <button className="db-cell-edit" onClick={begin} aria-label={`Edit ${property.name}`}>
          ✎
        </button>
      )}
    </div>
  );
});
