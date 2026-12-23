import { useRef, useState } from 'react';
import { ArrowLeft, Archive, Check, Copy, Trash2 } from 'lucide-react';
import type { Id } from '../../shared/api';
import { DeleteManyDialog } from '@/components/DeleteManyDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { DateField } from '@/components/DateField';
import { SelectionBar } from '@/components/SelectionBar';
import { optionSwatch, type CellMember } from './presentation';
import { Avatar } from '@/shell/Avatar';
import { PropertyIcon } from './PropertyIcon';
import { bulkEditable } from './bulk';
import './record.css';
import { parseCell, type CellValue, type Property } from '../../shared/databases';
import { Hint } from '@/components/Hint';

type Member = CellMember;

/** Shown over the table while rows are checked: how many, and what to do with them. */
export function BulkBar({
  count,
  properties,
  members,
  editable,
  onSet,
  onArchive,
  onDuplicate,
  forever,
  onClear,
}: {
  count: number;
  properties: Property[];
  members: Member[];
  editable: boolean;
  onSet: (property: Property, value: CellValue) => Promise<void>;
  onArchive: () => Promise<void>;
  onDuplicate: () => Promise<void>;
  /** The checked rows by name, for Delete forever (KOB-146). */
  forever?: { workspaceId: Id<'workspaces'>; rows: { id: string; name: string }[] };
  onClear: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return (
    <SelectionBar count={count} label="Selected rows" onClear={onClear}>
      {editable && (
        <>
          <SetProperty
            properties={properties.filter(bulkEditable)}
            members={members}
            disabled={busy}
            onSet={(property, value) => act(() => onSet(property, value))}
          />
          <Button requiresServer size="sm" variant="ghost" disabled={busy} onClick={() => void act(onDuplicate)}>
            <Copy />
            Duplicate
          </Button>
          <Button requiresServer size="sm" variant="ghost" disabled={busy} onClick={() => void act(onArchive)}>
            <Archive />
            Archive
          </Button>
          {forever && (
            <Button
              size="sm"
              variant="ghost"
              className="text-danger-fg"
              disabled={busy}
              aria-haspopup="dialog"
              onClick={() => setDeleting(true)}
            >
              <Trash2 />
              Delete forever
            </Button>
          )}
        </>
      )}
      {forever && (
        <DeleteManyDialog
          workspaceId={forever.workspaceId}
          targets={forever.rows.map((r) => ({ kind: 'row', id: r.id as Id<'databaseRows'> }))}
          nameOf={(id) => forever.rows.find((r) => r.id === id)?.name ?? 'A row'}
          open={deleting}
          onOpenChange={setDeleting}
          onDeleted={onClear}
        />
      )}
    </SelectionBar>
  );
}

/** Pick a property, then its value. The value replaces what each checked row has. */
function SetProperty({
  properties,
  members,
  disabled,
  onSet,
}: {
  properties: Property[];
  members: Member[];
  disabled: boolean;
  onSet: (property: Property, value: CellValue) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [property, setProperty] = useState<Property | null>(null);
  // A value's buttons stayed live while it was written, so a double click wrote it twice, with two Undos. One write
  // at a time; a failed one (already toasted by the write) leaves the popover open to try again.
  const saving = useRef(false);
  const [writing, setWriting] = useState(false);
  const done = async (value: CellValue) => {
    if (!property || saving.current) return;
    saving.current = true;
    setWriting(true);
    try {
      await onSet(property, value);
      setOpen(false);
    } catch {
      // The write said what went wrong.
    } finally {
      saving.current = false;
      setWriting(false);
    }
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setProperty(null);
      }}
    >
      <PopoverTrigger render={<Button size="sm" variant="ghost" disabled={disabled || !properties.length} />}>
        Set property
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-2rem)] p-1">
        {!property ? (
          <div role="listbox" aria-label="Property to set" className="max-h-80 overflow-auto">
            {properties.map((p) => {
              return (
                <Button
                  variant="ghost"
                  key={p.id}
                  role="option"
                  aria-selected={false}
                  className="db-option-row"
                  onClick={() => setProperty(p)}
                >
                  <PropertyIcon type={p.type} className="text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                </Button>
              );
            })}
          </div>
        ) : (
          <div className="grid gap-1">
            <div className="flex items-center gap-1 px-1 pt-1">
              <Hint label="Back to properties">
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Back to properties"
                  onClick={() => setProperty(null)}
                >
                  <ArrowLeft />
                </Button>
              </Hint>
              <p className="min-w-0 truncate text-sm font-medium">Set {property.name}</p>
            </div>
            <fieldset disabled={writing} aria-busy={writing} className="m-0 min-w-0 border-0 p-0">
              <BulkValue key={property.id} property={property} members={members} onDone={(value) => void done(value)} />
            </fieldset>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** A value editor for one property type, with no row behind it. */
function BulkValue({
  property,
  members,
  onDone,
}: {
  property: Property;
  members: Member[];
  onDone: (value: CellValue) => void;
}) {
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const clear = (
    <Button variant="ghost" className="db-option-row text-muted-foreground" onClick={() => onDone(null)}>
      Clear the value
    </Button>
  );
  if (property.type === 'checkbox')
    return (
      <div className="grid">
        <Button variant="ghost" className="db-option-row" onClick={() => onDone(true)}>
          Checked
        </Button>
        <Button variant="ghost" className="db-option-row" onClick={() => onDone(false)}>
          Not checked
        </Button>
      </div>
    );
  if (['select', 'status', 'multi_select', 'person'].includes(property.type)) {
    const multiple = ['multi_select', 'person'].includes(property.type);
    const options: { id: string; name: string; color?: string; agent?: boolean; url?: string }[] =
      property.type === 'person' ? members.filter((m) => !m.archived && !m.form) : (property.settings?.options ?? []);
    return (
      <div className="grid">
        <div className="max-h-64 overflow-auto" role={multiple ? 'group' : 'listbox'} aria-label={property.name}>
          {options.map((option) => {
            const on = picked.includes(option.id);
            return (
              <Button
                variant="ghost"
                key={option.id}
                role={multiple ? 'checkbox' : 'option'}
                aria-checked={multiple ? on : undefined}
                aria-selected={multiple ? undefined : false}
                className="db-option-row"
                onClick={() => {
                  if (!multiple) onDone(option.id);
                  else setPicked(on ? picked.filter((id) => id !== option.id) : [...picked, option.id]);
                }}
              >
                {property.type === 'person' ? (
                  <span className="inline-flex max-w-48 min-w-0 items-center gap-2">
                    <Avatar name={option.name} url={option.url} agent={option.agent} size="sm" />
                    <span className="truncate">{option.name}</span>
                  </span>
                ) : (
                  <Badge tone={optionSwatch(option.color).tone} className="max-w-48">
                    <span className="truncate">{option.name}</span>
                  </Badge>
                )}
                {on && <Check aria-hidden className="ml-auto" />}
              </Button>
            );
          })}
          {!options.length && <p className="px-2 py-3 text-sm text-muted-foreground">No options yet.</p>}
        </div>
        {clear}
        {multiple && (
          <div className="flex justify-end border-t p-1.5">
            <Button size="sm" variant="primary" onClick={() => onDone(picked)}>
              Apply
            </Button>
          </div>
        )}
      </div>
    );
  }
  const apply = () => {
    try {
      if (property.type === 'date') onDone(text ? { start: text } : null);
      else onDone(parseCell(text, property));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Check the value');
    }
  };
  return (
    <form
      className="grid gap-2 p-2"
      onSubmit={(event) => {
        event.preventDefault();
        apply();
      }}
    >
      {property.type === 'date' ? (
        <DateField
          autoFocus
          aria-label={property.name}
          aria-invalid={!!problem}
          value={text}
          onChange={(next) => {
            setText(next);
            setProblem('');
          }}
        />
      ) : (
        <Input
          autoFocus
          aria-label={property.name}
          aria-invalid={!!problem}
          type={property.type === 'email' ? 'email' : 'text'}
          inputMode={property.type === 'number' ? 'decimal' : undefined}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setProblem('');
          }}
        />
      )}
      {problem && (
        <p role="alert" className="text-xs text-danger-fg">
          {problem}
        </p>
      )}
      <div className="flex items-center justify-between gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => onDone(null)}>
          Clear the value
        </Button>
        <Button type="submit" size="sm" variant="primary">
          Apply
        </Button>
      </div>
    </form>
  );
}
