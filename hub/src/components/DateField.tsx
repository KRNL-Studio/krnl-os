import { day as formatDay, longDay, monthYear, shortDay, stamp } from '@/lib/dates';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { addDays, addMonths, endOfMonth, format, getISODay, isValid, parseISO, startOfMonth } from 'date-fns';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { composing } from '@/lib/keys';
import { cn } from '@/lib/utils';

/*
 * The app's date control. A native <input type="date"> takes none of the tokens, and an empty one in Safari and the
 * Mac app shows today's date in full ink, so a date that is not set looks set. Values are the strings the native
 * inputs gave: '' for none, 'YYYY-MM-DD' for a day, 'YYYY-MM-DDTHH:mm' with a time.
 */

const DAY = 'yyyy-MM-dd';
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];

/** A value's day at local midnight, or null when it has none. */
function dayOf(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const d = parseISO(value.slice(0, 10));
  return isValid(d) ? d : null;
}

/** How a value reads on its field: "3 Oct 2026", or "3 Oct 2026, 09:30" with a time. */
function dateLabel(value: string, compact: boolean): string {
  const day = dayOf(value);
  if (!day) return '';
  const time = value.length > 10 ? value.slice(11, 16) : '';
  return time ? stamp(day, time) : compact ? shortDay(day) : formatDay(day);
}

/**
 * A typed time as 'HH:mm' on the 24-hour clock, or null. `whole` takes only a time written out in full (9:30, 09:30,
 * 0930); otherwise an hour alone (9) or three digits (930) read too.
 */
function readTime(text: string, whole: boolean): string | null {
  const t = text.trim();
  const m = whole
    ? /^(\d{1,2})[:.](\d{2})$|^(\d{2})(\d{2})$/.exec(t)
    : /^(\d{1,2})(?:[:.](\d{2}))?$|^(\d{1,2})(\d{2})$/.exec(t);
  if (!m) return null;
  const hour = Number(m[1] ?? m[3]);
  const minute = Number(m[2] ?? m[4] ?? 0);
  if (hour > 23 || minute > 59) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * The time in a date field, on the 24-hour clock as the field reads it, in the app's own input. A time written out
 * in full is written as it is typed, as the browser's time input did, so Enter in a cell editor saves it; a short
 * one (9) is written out (09:00) on Enter or on leaving, and anything else, an empty field too, goes back to the
 * time before.
 */
export function TimeInput({
  value,
  disabled = false,
  label,
  placeholder = '09:00',
  onChange,
}: {
  value: string;
  disabled?: boolean;
  /** What a screen reader calls it, where no label stands round it. */
  label?: string;
  placeholder?: string;
  onChange: (time: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  // A new time from outside (a day picked, Today) replaces what is typed, during render rather than in an effect.
  const [held, setHeld] = useState(value);
  if (held !== value) {
    setHeld(value);
    setDraft(value);
  }
  const settle = () => {
    // An emptied field keeps the time it had, as the browser's input wrote nothing for an empty one.
    const next = draft.trim() ? readTime(draft, false) : value;
    setDraft(next ?? value);
    if (next && next !== value) onChange(next);
    return next !== value;
  };
  return (
    <Input
      inputMode="numeric"
      autoComplete="off"
      aria-label={label}
      placeholder={placeholder}
      maxLength={5}
      value={draft}
      disabled={disabled}
      onChange={(e) => {
        setDraft(e.target.value);
        const next = readTime(e.target.value, true);
        if (next && next !== value) onChange(next);
      }}
      onBlur={() => settle()}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' || composing(e)) return;
        e.preventDefault();
        // A time just written out, or a wrong one put back, is not yet what the field holds: this Enter settles it
        // and stops short of a cell editor's save. A time already written goes on to the save, as it did.
        if (settle()) e.stopPropagation();
      }}
      // The label round it is muted; a time that is set reads in full ink, as the date above it does.
      className="h-8 w-20 text-foreground tabular-nums"
    />
  );
}

/**
 * A month of days to pick one from. Arrow keys move a day or a week, Page Up and Page Down a month (a year with
 * Shift), Home and End go to the start and end of the week, and Enter or Space picks.
 */
export function Calendar({
  value,
  onSelect,
  id,
  className,
}: {
  value: string;
  onSelect: (day: string) => void;
  id?: string;
  className?: string;
}) {
  const chosen = dayOf(value);
  const picked = chosen ? format(chosen, DAY) : '';
  const [focus, setFocus] = useState<Date>(() => chosen ?? new Date());
  // A day chosen from outside the grid (Today, with the time still open to change) brings its month into view; the
  // calendar stayed on whatever month was paged to, so the chosen day was nowhere to be seen.
  const [shownPick, setShownPick] = useState(picked);
  if (shownPick !== picked) {
    setShownPick(picked);
    if (chosen && format(focus, 'yyyy-MM') !== format(chosen, 'yyyy-MM')) setFocus(chosen);
  }
  const grid = useRef<HTMLDivElement>(null);
  const moved = useRef(false);
  const focused = format(focus, DAY);
  const today = format(new Date(), DAY);
  const weeks = useMemo(() => {
    const first = startOfMonth(focus);
    const cells: (Date | null)[] = [
      ...Array.from({ length: getISODay(first) - 1 }, () => null),
      ...Array.from({ length: endOfMonth(first).getDate() }, (_, i) => addDays(first, i)),
    ];
    while (cells.length % 7) cells.push(null);
    return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
  }, [focus]);

  // Focus follows the keys, and only the keys: a re-render or a click on the month arrows leaves it where it is.
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLButtonElement>(`[data-day="${focused}"]`)?.focus({ preventScroll: true });
  }, [focused]);

  const onKeyDown = (e: KeyboardEvent) => {
    const steps: Record<string, () => Date> = {
      ArrowLeft: () => addDays(focus, -1),
      ArrowRight: () => addDays(focus, 1),
      ArrowUp: () => addDays(focus, -7),
      ArrowDown: () => addDays(focus, 7),
      PageUp: () => addMonths(focus, e.shiftKey ? -12 : -1),
      PageDown: () => addMonths(focus, e.shiftKey ? 12 : 1),
      Home: () => addDays(focus, 1 - getISODay(focus)),
      End: () => addDays(focus, 7 - getISODay(focus)),
    };
    const step = steps[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    moved.current = true;
    setFocus(step());
  };

  return (
    <div className={cn('w-62 select-none max-md:w-80', className)}>
      <div className="mb-1 flex items-center justify-between gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Previous month"
          onClick={() => setFocus(addMonths(focus, -1))}
        >
          <ChevronLeft />
        </Button>
        <p className="text-sm font-medium" aria-live="polite">
          {monthYear(focus)}
        </p>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Next month"
          onClick={() => setFocus(addMonths(focus, 1))}
        >
          <ChevronRight />
        </Button>
      </div>
      <div ref={grid} id={id} role="grid" aria-label={monthYear(focus)} onKeyDown={onKeyDown}>
        <div role="row" className="grid grid-cols-7">
          {WEEKDAYS.map((d) => (
            <span key={d} role="columnheader" className="grid h-7 place-items-center text-2xs text-subtle-foreground">
              {d}
            </span>
          ))}
        </div>
        {weeks.map((week, w) => (
          <div key={w} role="row" className="grid grid-cols-7">
            {week.map((day, i) => {
              if (!day) return <span key={i} role="gridcell" />;
              const key = format(day, DAY);
              return (
                <span key={key} role="gridcell" aria-selected={key === picked}>
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    data-day={key}
                    tabIndex={key === focused ? 0 : -1}
                    aria-label={longDay(day)}
                    aria-current={key === today ? 'date' : undefined}
                    onClick={() => onSelect(key)}
                    onFocus={() => key !== focused && setFocus(day)}
                    // The one focus ring stands 2px off the day, so it shows on the picked day's ink fill too.
                    className={cn(
                      'relative mx-auto grid place-items-center border-0 font-normal tabular-nums text-foreground focus-visible:z-10 max-md:size-11',
                      key === today && 'font-medium underline decoration-1 underline-offset-4',
                      key === picked && 'bg-foreground text-background hover:bg-foreground hover:text-background',
                    )}
                  >
                    {formatDay(day, 'number')}
                  </Button>
                </span>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * A date field: a button that reads the date, or its placeholder in muted ink when there is none, opening a month to
 * pick from with Today and Clear. `withTime` adds a time, and the value becomes 'YYYY-MM-DDTHH:mm'.
 */
export function DateField({
  value,
  onChange,
  withTime = false,
  placeholder = 'No date',
  disabled = false,
  look = 'field',
  autoFocus,
  word,
  className,
  'aria-label': label,
  'aria-invalid': invalid,
}: {
  'value': string;
  'onChange': (value: string) => void;
  'withTime'?: boolean;
  'placeholder'?: string;
  'disabled'?: boolean;
  /** `field` stands with inputs, in their outline; `picker` stands with the issue pickers, a quiet button. */
  'look'?: 'field' | 'picker';
  'autoFocus'?: boolean;
  /** The date as a word in a sentence ("Friday"): these words alone, in the look `className` gives. */
  'word'?: string;
  'className'?: string;
  'aria-label'?: string;
  'aria-invalid'?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const gridId = useId();
  const shown = dateLabel(value, look === 'picker');
  const day = shown ? value.slice(0, 10) : '';
  const time = value.length > 10 ? value.slice(11, 16) : '';
  const pick = (next: string) => {
    if (!withTime) {
      onChange(next);
      setOpen(false);
      return;
    }
    // A day picked before any time starts at nine; the time stays open to change.
    onChange(`${next}T${time || '09:00'}`);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        disabled={disabled}
        autoFocus={autoFocus}
        aria-label={label ? `${label}: ${shown || placeholder}` : undefined}
        aria-invalid={invalid || undefined}
        // Its own ink and weight, whatever the label round it uses: only the placeholder is muted. Spec 3.9: an
        // input's 32 px, radius 6, --card ground and --input edge; focus is the one global ring.
        className={word ? className : cn(
          'inline-flex min-w-0 items-center gap-1.5 text-left font-normal whitespace-nowrap text-foreground transition-colors duration-(--dur-fast) hover:duration-0 disabled:pointer-events-none disabled:opacity-45 [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-faint-foreground',
          look === 'field'
            ? 'h-8 w-full rounded-md border border-input bg-card px-3 text-base hover:border-border-strong aria-expanded:border-border-strong aria-invalid:border-danger-fg'
            : 'h-7 rounded-md px-2 text-sm hover:bg-fill-hover aria-expanded:bg-fill-selected',
          className,
        )}
      >
        {word ?? (
          <>
            <CalendarDays aria-hidden />
            <span className={cn('min-w-0 truncate', !shown && 'text-subtle-foreground')}>{shown || placeholder}</span>
          </>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        // No taller than the room over or under the field, as a menu or a select is: a calendar flipped above ran off the top.
        className="max-h-(--available-height) w-auto gap-2 overflow-y-auto p-2"
        initialFocus={() => document.getElementById(gridId)?.querySelector<HTMLElement>('[tabindex="0"]') ?? true}
        onKeyDown={(e) => {
          // Inside another popover (a database cell's editor), Escape closes this one only.
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        <Calendar id={gridId} value={day} onSelect={pick} />
        {withTime && (
          <label className="flex items-center justify-between gap-2 px-1 text-sm text-muted-foreground">
            Time
            <TimeInput value={time} disabled={!day} onChange={(next) => onChange(`${day}T${next}`)} />
          </label>
        )}
        <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => pick(format(new Date(), DAY))}>
            Today
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!value}
            onClick={() => {
              onChange('');
              setOpen(false);
            }}
          >
            Clear
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
