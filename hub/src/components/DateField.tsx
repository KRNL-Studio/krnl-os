import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { addDays, addMonths, endOfMonth, format, getISODay, isValid, parseISO, startOfMonth } from 'date-fns';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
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
function dateLabel(value: string): string {
  const day = dayOf(value);
  if (!day) return '';
  const time = value.length > 10 ? value.slice(11, 16) : '';
  return `${format(day, 'd MMM yyyy')}${time ? `, ${time}` : ''}`;
}

/**
 * A month of days to pick one from. Arrow keys move a day or a week, Page Up and Page Down a month (a year with
 * Shift), Home and End go to the start and end of the week, and Enter or Space picks.
 */
export function Calendar({ value, onSelect, id, className }: { value: string; onSelect: (day: string) => void; id?: string; className?: string }) {
  const chosen = dayOf(value);
  const picked = chosen ? format(chosen, DAY) : '';
  const [focus, setFocus] = useState<Date>(() => chosen ?? new Date());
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
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Previous month" onClick={() => setFocus(addMonths(focus, -1))}>
          <ChevronLeft />
        </Button>
        <p className="text-sm font-medium" aria-live="polite">
          {format(focus, 'MMMM yyyy')}
        </p>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Next month" onClick={() => setFocus(addMonths(focus, 1))}>
          <ChevronRight />
        </Button>
      </div>
      <div ref={grid} id={id} role="grid" aria-label={format(focus, 'MMMM yyyy')} onKeyDown={onKeyDown}>
        <div role="row" className="grid grid-cols-7">
          {WEEKDAYS.map((d) => (
            <span key={d} role="columnheader" className="grid h-7 place-items-center text-2xs text-muted-foreground">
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
                  <button
                    type="button"
                    data-day={key}
                    tabIndex={key === focused ? 0 : -1}
                    aria-label={format(day, 'EEEE d MMMM yyyy')}
                    aria-current={key === today ? 'date' : undefined}
                    onClick={() => onSelect(key)}
                    onFocus={() => key !== focused && setFocus(day)}
                    className={cn(
                      'mx-auto grid size-8 place-items-center rounded-md text-sm tabular-nums outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring max-md:size-11',
                      key === today && 'font-semibold underline decoration-1 underline-offset-4',
                      key === picked && 'bg-foreground text-background hover:bg-foreground',
                    )}
                  >
                    {day.getDate()}
                  </button>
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
  className,
  'aria-label': label,
  'aria-invalid': invalid,
}: {
  value: string;
  onChange: (value: string) => void;
  withTime?: boolean;
  placeholder?: string;
  disabled?: boolean;
  /** `field` stands with inputs, in their outline; `picker` stands with the issue pickers, a quiet button. */
  look?: 'field' | 'picker';
  autoFocus?: boolean;
  className?: string;
  'aria-label'?: string;
  'aria-invalid'?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const gridId = useId();
  const shown = dateLabel(value);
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
        className={cn(
          'inline-flex min-w-0 items-center gap-1.5 text-left text-base whitespace-nowrap outline-none disabled:pointer-events-none disabled:opacity-50 aria-expanded:bg-muted [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground',
          look === 'field'
            ? 'h-8 w-full rounded-lg border border-input bg-transparent px-2.5 hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive aria-invalid:focus-visible:ring-destructive dark:bg-input/30'
            : 'h-7 rounded-md px-1.5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
          className,
        )}
      >
        <CalendarDays aria-hidden />
        <span className={cn('min-w-0 truncate', !shown && 'text-muted-foreground')}>{shown || placeholder}</span>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-auto gap-2 p-2"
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
            <Input
              type="time"
              value={time || '09:00'}
              disabled={!day}
              onChange={(e) => e.target.value && onChange(`${day}T${e.target.value}`)}
              className="h-8 w-28"
            />
          </label>
        )}
        <div className="flex items-center justify-between gap-2 border-t pt-2">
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
