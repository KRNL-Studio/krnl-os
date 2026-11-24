import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveCalendar } from '../resolve';
import type { CalendarViewBlock } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';
import { toneFor } from './optionTone';

/** Upcoming dates as an agenda: overdue, today, the next 7 days and later. Renewals, deadlines, bills. */
export function CalendarView({ block }: { block: CalendarViewBlock }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveCalendar(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  return (
    <BlockFrame blockId={block.id} kind="calendar_view" title={data.title ?? data.databaseName} meta={`By ${data.dateName.toLowerCase()}`}>
      {r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />}
      {data.count === 0 ? (
        <EmptyLine>Nothing coming up.</EmptyLine>
      ) : (
        <div className="flex flex-col gap-3">
          {data.buckets.map((bucket) => (
            <section key={bucket.key} aria-label={bucket.label} data-bucket={bucket.key} className="flex flex-col gap-1">
              {/* Overdue is the one that waits on you. */}
              <h4 className={cn('text-xs font-medium', bucket.key === 'overdue' ? 'text-accent-500' : 'text-muted-foreground')}>{bucket.label}</h4>
              <ul className="flex flex-col divide-y divide-border">
                {bucket.entries.map((e) => (
                  <li key={e.id} data-row-id={e.id} className="flex min-w-0 items-center gap-3 py-1.5">
                    <time dateTime={e.day} className="w-24 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                      {e.dayLabel}
                    </time>
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">{e.title}</span>
                    {e.badge && <Badge tone={toneFor(e.badge.color)} className="hidden sm:inline-flex">{e.badge.text}</Badge>}
                    <span className="w-20 shrink-0 text-right text-xs text-muted-foreground">{e.relative}</span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </BlockFrame>
  );
}
