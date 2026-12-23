import { memo, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { Check, Pencil, X } from 'lucide-react';
import { Markdown } from '@/chat/Markdown';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { DateField } from '@/components/DateField';
import { Avatar } from '@/shell/Avatar';
import {
  presentValue,
  optionSwatch,
  relativeDate,
  dateInputValue,
  dateFromInput,
  type CellMember,
} from './presentation';
import { RelationCell } from './RelationCell';
import {
  automatic,
  displayValue,
  parseCell,
  resultType,
  type CellValue,
  type DatabaseRow,
  type Property,
} from '../../shared/databases';
import { composing } from '@/lib/keys';
import { cellHref } from './cellHref';
import { cn } from '@/lib/utils';
import { Hint } from '@/components/Hint';

type Member = CellMember;
type DateValue = Extract<CellValue, { start: string }>;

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
  wrap = false,
  replace,
  selectOnEdit,
  onFinishEditing,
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
  /** Long values wrap instead of truncating (the record page). */
  wrap?: boolean;
  replace?: React.Ref<(key: string) => void>;
  selectOnEdit?: boolean;
  onFinishEditing?: () => void;
}) {
  if (error) return <span className="break-words text-danger-fg">Error: {error}</span>;
  if (property.type === 'relation')
    return <RelationCell property={property} value={value} relations={relations} editable={editable} commit={commit} />;
  if (property.type === 'date' && editable)
    return <DateCell property={property} value={value} commit={commit} wrap={wrap} />;
  if (property.type === 'checkbox')
    return (
      <span className="inline-flex min-w-11 items-center">
        <Checkbox
          aria-label={property.name}
          checked={value === true}
          disabled={!editable}
          onCheckedChange={(checked) => commit(checked)}
        />
      </span>
    );
  if (property.type === 'files')
    return (
      <div className="flex min-w-0 items-center gap-2">
        <Button variant="link" size="xs" className="min-w-0 truncate px-0" onClick={open}>
          {Array.isArray(value) && value.length
            ? `${value.length} file${value.length === 1 ? '' : 's'}`
            : 'Attach files'}
        </Button>
        {editable && upload && (
          <label className="cursor-pointer text-xs text-muted-foreground">
            +
            <Input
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
  if (['select', 'status', 'multi_select', 'person'].includes(property.type))
    return (
      <OptionCell property={property} value={value} members={members} editable={editable} commit={commit} wrap={wrap} />
    );
  if (computedCheckbox(property))
    return value === true ? (
      <Badge tone="done" aria-label={`${property.name}: yes`}>
        <Check aria-hidden />
        Yes
      </Badge>
    ) : (
      <span className="text-muted-foreground" aria-label={`${property.name}: no`}>
        No
      </span>
    );
  return (
    <TextCell
      property={property}
      value={value}
      members={members}
      editable={editable}
      commit={commit}
      open={open}
      wrap={wrap}
      replace={replace}
      selectOnEdit={selectOnEdit}
      onFinishEditing={onFinishEditing}
    />
  );
});

/** A formula or rollup whose result is a checkbox: it shows a check, never the text "false". */
function computedCheckbox(property: Property) {
  return ['formula', 'rollup'].includes(property.type) && resultType(property) === 'checkbox';
}

const valueClass = (wrap: boolean, empty: boolean) =>
  `min-w-0 ${wrap ? 'whitespace-normal break-words' : 'truncate'} ${empty ? 'text-muted-foreground' : ''}`;

/** Long text on a row page shows four lines, with Show more when there is more. */
function Clamp({ children }: { children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || open) return;
    const check = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, children]);
  return (
    <div className="min-w-0">
      <div ref={box} className={open ? '' : 'line-clamp-4'}>
        {children}
      </div>
      {(overflows || open) && (
        <Button variant="ghost" size="xs" className="mt-0.5 -ml-2 text-muted-foreground" onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </div>
  );
}

/** The pencil sits beside the value, never over it, so long values are not clipped by it. */
function EditButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Hint label={label}>
      <Button variant="ghost" size="icon-xs" className="db-cell-edit" onClick={onClick} aria-label={label}>
        <Pencil aria-hidden />
      </Button>
    </Hint>
  );
}

function OptionCell({
  property,
  value,
  members,
  editable,
  commit,
  wrap,
}: {
  property: Property;
  value?: CellValue;
  members: Member[];
  editable: boolean;
  commit: (value: CellValue) => void;
  wrap: boolean;
}) {
  const [open, setOpen] = useState(false);
  const multiple = ['multi_select', 'person'].includes(property.type);
  const selected = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  const [picked, setPicked] = useState<string[]>(selected);
  // An archived agent or a form is offered only where it is chosen already, so it can be taken out but not put in.
  const options: { id: string; name: string; color?: string; agent?: boolean; url?: string }[] =
    property.type === 'person'
      ? members
          .filter((m) => !(m.archived || m.form) || selected.includes(m.id) || picked.includes(m.id))
          .map((m) => (m.archived ? { ...m, name: `${m.name} (archived)` } : m))
      : (property.settings?.options ?? []);
  const named: { id: string; name: string; color?: string; agent?: boolean; url?: string }[] =
    property.type === 'person' ? members : options;
  const change = (next: string[]) => {
    setPicked(next);
    commit(multiple ? next : (next[0] ?? null));
  };
  const select = (id: string) => {
    if (!multiple) {
      change([id]);
      setOpen(false);
      return;
    }
    change(picked.includes(id) ? picked.filter((item) => item !== id) : [...picked, id]);
  };
  const pills = selected.map((id) => {
    const option = named.find((o) => o.id === id);
    // People are named with their avatar, as everywhere else in the app; options are coloured pills.
    if (property.type === 'person')
      return (
        <span key={id} className="inline-flex max-w-full min-w-0 items-center gap-1.5">
          <Avatar name={option?.name ?? 'Member'} url={option?.url} agent={option?.agent} size="sm" />
          <span className={wrap ? 'min-w-0' : 'truncate'}>{option?.name ?? 'Member'}</span>
        </span>
      );
    const swatch = optionSwatch(option?.color);
    return (
      <Badge key={id} tone={swatch.tone} className={wrap ? 'max-w-full whitespace-normal' : 'max-w-full'}>
        <span className="truncate">{option?.name ?? 'Unknown option'}</span>
      </Badge>
    );
  });
  const display = (
    <span
      data-pills
      className={cn('flex min-w-0 flex-wrap items-center', property.type === 'person' ? 'gap-x-3 gap-y-1' : 'gap-1')}
    >
      {pills.length ? (
        pills
      ) : (
        <span data-empty className="text-muted-foreground">
          Empty
        </span>
      )}
    </span>
  );
  if (!editable) return <div className="min-w-0">{display}</div>;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setPicked(selected);
      }}
    >
      <div className="flex min-w-0 items-start gap-1">
        <PopoverTrigger className="min-w-0 flex-1 rounded-xs text-left" aria-label={`Edit ${property.name}`}>
          {display}
        </PopoverTrigger>
      </div>
      <PopoverContent
        align="start"
        className="db-option-picker w-64 max-w-[calc(100vw-2rem)] p-1"
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') setOpen(false);
        }}
      >
        <div role={multiple ? 'group' : 'listbox'} aria-label={property.name} className="max-h-72 overflow-auto">
          {!multiple && (
            <Button
              variant="ghost"
              role="option"
              aria-selected={selected.length === 0}
              className="db-option-row"
              onClick={() => select('')}
            >
              <span className="flex-1 text-muted-foreground">Empty</span>
              {selected.length === 0 && <Check aria-hidden />}
            </Button>
          )}
          {options.length === 0 && (
            <p className="px-2 py-3 text-sm text-muted-foreground">
              {property.type === 'person' ? 'No members yet' : 'No options yet. Add them in property settings.'}
            </p>
          )}
          {options.map((option) => {
            const on = multiple ? picked.includes(option.id) : selected.includes(option.id);
            const swatch = optionSwatch(option.color);
            return (
              <Button
                variant="ghost"
                key={option.id}
                role={multiple ? 'checkbox' : 'option'}
                aria-checked={multiple ? on : undefined}
                aria-selected={multiple ? undefined : on}
                className="db-option-row"
                onClick={() => select(option.id)}
              >
                {property.type === 'person' ? (
                  <span className="inline-flex max-w-48 min-w-0 items-center gap-2">
                    <Avatar name={option.name} url={option.url} agent={option.agent} size="sm" />
                    <span className="truncate">{option.name}</span>
                  </span>
                ) : (
                  <Badge tone={swatch.tone} className="max-w-48">
                    <span className="truncate">{option.name}</span>
                  </Badge>
                )}
                {on && <Check aria-hidden className="ml-auto" />}
              </Button>
            );
          })}
        </div>
        {multiple && (
          <div className="flex justify-end border-t p-1.5">
            <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Type-to-edit for text-like properties. Enter or blur saves; Escape discards. */
function TextCell({
  property,
  value,
  members,
  editable,
  commit,
  open,
  wrap,
  replace,
  selectOnEdit,
  onFinishEditing,
}: {
  property: Property;
  value?: CellValue;
  members: Member[];
  editable: boolean;
  commit: (value: CellValue) => void;
  open?: () => void;
  wrap: boolean;
  replace?: React.Ref<(key: string) => void>;
  selectOnEdit?: boolean;
  onFinishEditing?: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState('');
  const focusAfterEditing = useRef<HTMLElement | null>(null);
  const afterEditing = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!editing) {
      focusAfterEditing.current?.focus({ preventScroll: true });
      focusAfterEditing.current = null;
      const finish = afterEditing.current;
      afterEditing.current = undefined;
      finish?.();
    }
  }, [editing]);
  const names = Object.fromEntries(members.map((m) => [m.id, m.name]));
  const canEdit = editable && !automatic(property.type);
  const start = (text: string) => {
    if (!canEdit) return;
    setDraft(text);
    setProblem('');
    setEditing(true);
  };
  const begin = () => start(displayValue(value, property));
  useImperativeHandle(replace, () => start);
  const finish = (input?: HTMLInputElement) => {
    focusAfterEditing.current = input?.closest<HTMLElement>('[role="treegrid"]') ?? null;
    afterEditing.current = onFinishEditing;
    setEditing(false);
  };
  const save = (input?: HTMLInputElement) => {
    try {
      commit(parseCell(draft, property));
      finish(input);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Check the value');
    }
  };
  if (editing) {
    const inputType =
      property.type === 'email'
        ? 'email'
        : property.type === 'url'
          ? 'url'
          : property.type === 'phone'
            ? 'tel'
            : 'text';
    return (
      <div className="min-w-0">
        <Input
          autoFocus
          type={inputType}
          inputMode={property.type === 'number' ? 'decimal' : undefined}
          aria-label={property.name}
          aria-invalid={!!problem}
          className="db-cell-input w-full"
          value={draft}
          onFocus={selectOnEdit ? (event) => event.currentTarget.select() : undefined}
          onChange={(e) => {
            setDraft(e.target.value);
            setProblem('');
          }}
          onBlur={() => save()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter' && !composing(event)) {
              event.preventDefault();
              save(event.currentTarget);
            }
            if (event.key === 'Escape' && !composing(event)) {
              event.preventDefault();
              finish(event.currentTarget);
            }
          }}
        />
        {problem && (
          <p role="alert" className="mt-1 text-xs text-danger-fg">
            {problem}
          </p>
        )}
      </div>
    );
  }
  let text = presentValue(value, property);
  if (['created_by', 'edited_by'].includes(property.type))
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
    text = relativeDate(value.start);
  const href = cellHref(property.type, value);
  const label = `Edit ${property.name}`;
  let body: React.ReactNode;
  // A title opens its row where a cell is given `open`. The table gives none: there the name is edited in
  // place (double-click or Enter), and the cell's Open button opens the row.
  const titleClass = `font-medium text-left ${wrap ? 'break-words' : 'line-clamp-2 break-words'}`;
  if (property.type === 'title')
    body = open ? (
      <Button variant="link" onClick={open} className={cn('h-auto px-0 text-foreground', titleClass)}>
        {text || 'Untitled'}
      </Button>
    ) : (
      <span className={titleClass}>{text || 'Untitled'}</span>
    );
  else if (property.type === 'text' && text)
    body = wrap ? (
      <Clamp>
        <Markdown body={text} names={names} className="db-wrap-text" />
      </Clamp>
    ) : (
      <Markdown body={text} names={names} className="db-inline-text truncate" />
    );
  else if (href)
    body = (
      <a
        href={href}
        target={property.type === 'url' ? '_blank' : undefined}
        rel="noreferrer"
        className={`text-primary ${wrap ? 'break-all' : 'block truncate'}`}
      >
        {text}
      </a>
    );
  else
    body = (
      <span data-empty={text ? undefined : ''} className={valueClass(wrap, !text)}>
        {text || 'Empty'}
      </span>
    );
  return (
    <div
      className={cn('flex min-w-0 gap-1', wrap ? 'items-start' : 'items-center')}
      onDoubleClick={begin}
      // On a row page a click on the value starts editing, as in a form; links and buttons keep their own click.
      onClick={
        wrap && canEdit
          ? (event) => {
              if (!(event.target as HTMLElement).closest('a, button')) begin();
            }
          : undefined
      }
    >
      <div className={wrap ? 'min-w-0' : 'min-w-0 flex-1'} data-cell-text>
        {body}
      </div>
      {canEdit && <EditButton label={label} onClick={begin} />}
    </div>
  );
}

/** Start, end, time, time zone. Edits stay in a draft until Done, Enter or a click outside. */
function DateCell({
  property,
  value,
  commit,
  wrap,
}: {
  property: Property;
  value?: CellValue;
  commit: (value: CellValue) => void;
  wrap: boolean;
}) {
  const current = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  const [open, setOpen] = useState(false);
  const [withTime, setWithTime] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [zone, setZone] = useState('');
  const [problem, setProblem] = useState('');
  const begin = () => {
    const timed = !!current?.start.includes('T');
    setWithTime(timed);
    setStart(current ? dateInputValue(current.start, timed) : '');
    setEnd(current?.end ? dateInputValue(current.end, timed) : '');
    setZone(current?.timeZone ?? '');
    setProblem('');
    setOpen(true);
  };
  /** Keeps the native value of an untouched field, so blurring it never changes the stored instant. */
  const same = (input: string, stored?: string) => !!stored && input === dateInputValue(stored, withTime);
  const save = (quiet: boolean) => {
    try {
      if (!start && !end) {
        if (current) commit(null);
        setOpen(false);
        return;
      }
      if (!start) throw new Error('Add a start date before an end date');
      const next: DateValue = {
        start: same(start, current?.start) ? current!.start : (dateFromInput(start, withTime) ?? ''),
      };
      if (end) next.end = same(end, current?.end) ? current!.end : (dateFromInput(end, withTime) ?? undefined);
      if (zone.trim()) next.timeZone = zone.trim();
      const unchanged = current && JSON.stringify(current) === JSON.stringify(next);
      if (!unchanged) commit(next);
      setOpen(false);
    } catch (error) {
      if (!quiet) setProblem(error instanceof Error ? error.message : 'Check the date');
      else setOpen(false);
    }
  };
  const flip = (timed: boolean) => {
    setWithTime(timed);
    const convert = (text: string) => (timed ? (text.length === 10 ? `${text}T00:00` : text) : text.slice(0, 10));
    setStart(convert(start));
    setEnd(convert(end));
  };
  const text = presentValue(value, property);
  const shown = property.settings?.relative && current ? relativeDate(current.start) : text;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) begin();
        else save(true);
      }}
    >
      <div className="flex min-w-0 items-start gap-1">
        <PopoverTrigger
          className={`min-w-0 rounded-xs text-left ${wrap ? '' : 'flex-1'}`}
          aria-label={`Edit ${property.name}`}
        >
          <span data-empty={shown ? undefined : ''} className={valueClass(wrap, !shown)}>
            {shown || 'Empty'}
          </span>
        </PopoverTrigger>
        <EditButton label={`Edit ${property.name}`} onClick={begin} />
      </div>
      <PopoverContent
        align="start"
        className="db-date-editor w-72 max-w-[calc(100vw-2rem)] space-y-3 p-3"
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
          }
          if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !composing(event)) {
            event.preventDefault();
            save(false);
          }
        }}
      >
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={withTime} onCheckedChange={(checked) => flip(checked)} />
          Include time
        </label>
        <div className="grid gap-1 text-sm">
          <span className="text-muted-foreground">Start</span>
          <DateField
            autoFocus
            withTime={withTime}
            aria-label="Start"
            value={start}
            onChange={(next) => {
              setStart(next);
              setProblem('');
            }}
          />
        </div>
        <div className="grid gap-1 text-sm">
          <span className="text-muted-foreground">End (optional)</span>
          <DateField
            withTime={withTime}
            aria-label="End"
            value={end}
            onChange={(next) => {
              setEnd(next);
              setProblem('');
            }}
          />
        </div>
        <label className="grid gap-1 text-sm">
          <span className="text-muted-foreground">Time zone</span>
          <Input
            className="db-cell-input"
            value={zone}
            placeholder="Asia/Kolkata"
            onChange={(e) => setZone(e.target.value)}
          />
        </label>
        {problem && (
          <p role="alert" className="text-xs text-danger-fg">
            {problem}
          </p>
        )}
        <div className="flex items-center justify-between gap-2 pt-1">
          <Button
            size="sm"
            variant="ghost"
            className="text-danger-fg"
            disabled={!current && !start && !end}
            onClick={() => {
              if (current) commit(null);
              setStart('');
              setEnd('');
              setZone('');
              setOpen(false);
            }}
          >
            <X aria-hidden />
            Clear date
          </Button>
          <Button size="sm" variant="primary" onClick={() => save(false)}>
            Done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
