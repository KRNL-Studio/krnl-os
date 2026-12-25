import { useCallback, useId, useMemo, useState, type ReactNode } from 'react';
import { Minus, Plus } from 'lucide-react';
import { TimeInput } from '@/components/DateField';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { calendarDay } from '@/lib/dates';
import { composing } from '@/lib/keys';
import { AskedFor } from '../Answered';
import { useIntelligentUi } from '../context';
import { useDay } from '../day';
import { useWidth } from '../draw/hooks';
import { Meter } from '../draw/parts';
import { addDays, logAsks, minutesOn, resolveLog, timeOf, type LogData, type LogEntry, type ResolveContext } from '../resolve';
import type { LogBlock, UiCellValue } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame } from './BlockFrame';
import { Choose } from './Choose';
import { DayStep } from './DayStep';
import { parseNumber } from './SetValueRow';
import { useEdits, type Values } from './useEdits';

/** The dots a number is filled in with. */
const DOTS = 9;
/** What the names beside the entries take of the width. */
const NAMES = 102;

/** One day's row, filled in where it stands. The first thing entered makes the row. */
export function LogView({ block }: { block: LogBlock }) {
  const { day, pick } = useDay();
  const asks = useMemo(() => logAsks(block, day), [block, day]);
  const resolve = useMemo(() => (b: LogBlock, source: Parameters<typeof resolveLog>[1], c: ResolveContext) => resolveLog(b, source, c, day), [day]);
  return (
    <AskedFor asks={asks}>
      <BlockData key={day} block={block} resolve={resolve}>
        {(data, repairs) => <Log block={block} data={data} repairs={repairs} day={day} onDay={pick} />}
      </BlockData>
    </AskedFor>
  );
}

function Log({ block, data, repairs, day, onDay }: { block: LogBlock; data: LogData; repairs: ReactNode; day: string; onDay: (day: string) => void }) {
  const { resolve: ctx, onExecuteAction } = useIntelligentUi();
  const { titleId } = data;
  const write = useCallback(
    async (rowId: string | undefined, values: Values) => {
      const { databaseId, datePropertyId } = block;
      await onExecuteAction?.(
        rowId ? { type: 'db_row_update', databaseId, rowId, values } : { type: 'db_row_create', databaseId, values: { ...(titleId && { [titleId]: calendarDay(day) }), [datePropertyId]: { start: day }, ...values } },
        { source: 'log', blockId: block.id },
      );
    },
    [block, day, titleId, onExecuteAction],
  );
  const now = useMemo(() => Object.fromEntries(data.entries.map((e) => [e.propertyId, e.value])), [data.entries]);
  const [values, edit] = useEdits(data.rowId, now, write);
  const [ref, width] = useWidth<HTMLUListElement>();
  return (
    <BlockFrame blockId={block.id} kind="log_block" title={data.title ?? 'Log it'} aside={<DayStep day={day} today={ctx.today} onDay={onDay} />}>
      {repairs}
      <ul ref={ref} className="ui-log">
        {data.entries.map((entry) => (
          <Entry key={entry.propertyId} day={day} width={width - NAMES} entry={{ ...entry, value: values[entry.propertyId] ?? null }} onEdit={onExecuteAction && ((value) => edit(entry.propertyId, value))} />
        ))}
      </ul>
    </BlockFrame>
  );
}

function Entry({ entry, day, width, onEdit }: { entry: LogEntry; day: string; width: number; onEdit?: (value: UiCellValue) => void }) {
  const { how, label, value, options, step, most } = entry;
  const id = useId();
  const name = <span id={id}>{label}</span>;
  if (how === 'number' && most === undefined)
    return (
      <li data-wide data-how={how}>
        {name}
        <Typed key={typeof value === 'number' ? value : ''} entry={entry} onEdit={onEdit} />
      </li>
    );
  if (how === 'number') {
    const now = typeof value === 'number' ? value : 0;
    const to = (v: number) => onEdit?.(Number(Math.max(0, Math.min(Math.max(most ?? v, now), v)).toFixed(2)));
    return (
      <li data-how={how}>
        {name}
        <Meter label={label} value={now} of={most ?? 1} dots={Math.min(DOTS, Math.max(1, Math.round((most ?? 1) / step)))} onSet={onEdit && to} says={entry.say(value)} />
        <b>{entry.say(value) || 'Not yet'}</b>
        <span className="ui-step">
          <Button variant="secondary" size="icon-sm" aria-label={`Less, ${label}`} disabled={!onEdit || now <= 0} onClick={() => to(now - step)}>
            <Minus aria-hidden />
          </Button>
          <Button variant="secondary" size="icon-sm" aria-label={`More, ${label}`} disabled={!onEdit} onClick={() => to(now + step)}>
            <Plus aria-hidden />
          </Button>
        </span>
      </li>
    );
  }
  return (
    <li data-wide data-how={how}>
      {name}
      {how === 'one' ? (
        <Choose label={label} width={width} value={typeof value === 'string' ? value : ''} onChoose={(v) => onEdit?.(v)} items={options.map((o) => ({ value: o.id, label: o.name }))} />
      ) : how === 'many' ? (
        <Many label={label} options={options} value={Array.isArray(value) ? value : []} onEdit={onEdit} />
      ) : how === 'tick' ? (
        <Switch aria-labelledby={id} checked={value === true} disabled={!onEdit} onCheckedChange={(on) => onEdit?.(on)} />
      ) : how === 'times' ? (
        <Times entry={entry} day={day} onEdit={onEdit} />
      ) : (
        <Words key={typeof value === 'string' ? value : ''} label={label} value={typeof value === 'string' ? value : ''} onEdit={onEdit} />
      )}
    </li>
  );
}

function Many({ label, options, value, onEdit }: { label: string; options: LogEntry['options']; value: string[]; onEdit?: (value: UiCellValue) => void }) {
  return (
    <span className="ui-chips" role="group" aria-label={label}>
      {options.map((o) => {
        const on = value.includes(o.id);
        return (
          <Button key={o.id} size="sm" variant={on ? 'primary' : 'secondary'} aria-pressed={on} disabled={!onEdit} onClick={() => onEdit?.(on ? value.filter((v) => v !== o.id) : [...value, o.id])}>
            {o.name}
          </Button>
        );
      })}
    </span>
  );
}

/** A number with no most to it, such as a weight, is typed. */
function Typed({ entry: { label, value, unit }, onEdit }: { entry: LogEntry; onEdit?: (value: UiCellValue) => void }) {
  const now = typeof value === 'number' ? String(value) : '';
  // What is not a number is put back to what was there.
  const keep = (field: HTMLInputElement) => {
    const next = parseNumber(field.value);
    if (field.value.trim() && next === null) field.value = now;
    else if (next !== value) onEdit?.(next);
  };
  return (
    <span className="ui-typed">
      <Input
        inputMode="decimal"
        autoComplete="off"
        aria-label={unit ? `${label}, ${unit}` : label}
        placeholder="0"
        defaultValue={now}
        disabled={!onEdit}
        onBlur={(e) => keep(e.target)}
        onKeyDown={(e) => e.key === 'Enter' && !composing(e) && e.currentTarget.blur()}
      />
      {unit && <span aria-hidden>{unit}</span>}
    </span>
  );
}

/** From when to when, on the clock. One that ends earlier than it began, began the day before. */
function Times({ entry: { label, value, say }, day, onEdit }: { entry: LogEntry; day: string; onEdit?: (value: UiCellValue) => void }) {
  const { timeZone } = useIntelligentUi().resolve;
  // Until both are in there is nothing to keep.
  const [half, setHalf] = useState({ from: '', to: '' });
  const at = minutesOn(value, day, timeZone);
  const now = at?.to === undefined ? half : { from: timeOf(at.from), to: timeOf(at.to) };
  const set = (part: Partial<typeof half>) => {
    const { from, to } = { ...now, ...part };
    setHalf({ from, to });
    if (from && to) onEdit?.({ start: `${from < to ? day : addDays(day, -1)}T${from}`, end: `${day}T${to}`, ...(timeZone && { timeZone }) });
  };
  return (
    <span className="ui-times" role="group" aria-label={label}>
      <TimeInput placeholder="--:--" label={`${label}, from`} value={now.from} disabled={!onEdit} onChange={(from) => set({ from })} />
      <span aria-hidden>to</span>
      <TimeInput placeholder="--:--" label={`${label}, to`} value={now.to} disabled={!onEdit} onChange={(to) => set({ to })} />
      <b>{say(value)}</b>
    </span>
  );
}

/** Words are kept when the hand leaves the field, or on Enter. */
function Words({ label, value, onEdit }: { label: string; value: string; onEdit?: (value: UiCellValue) => void }) {
  return (
    <Input
      aria-label={label}
      defaultValue={value}
      readOnly={!onEdit}
      onBlur={(e) => e.target.value.trim() !== value && onEdit?.(e.target.value.trim())}
      onKeyDown={(e) => e.key === 'Enter' && !composing(e) && e.currentTarget.blur()}
    />
  );
}
