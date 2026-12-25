import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { calendarDay } from '@/lib/dates';
import { addDays } from '../resolve';

/** The day a block is about, and the way to the ones beside it. There is nothing after today. */
export function DayStep({ day, today, onDay }: { day: string; today: string; onDay: (day: string) => void }) {
  return (
    <>
      <span>{day === today ? 'Today' : day === addDays(today, -1) ? 'Yesterday' : calendarDay(day)}</span>
      <Button variant="ghost" size="icon-sm" aria-label="The day before" onClick={() => onDay(addDays(day, -1))}>
        <ChevronLeft aria-hidden />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="The day after" disabled={day >= today} onClick={() => onDay(addDays(day, 1))}>
        <ChevronRight aria-hidden />
      </Button>
    </>
  );
}
