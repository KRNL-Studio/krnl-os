import { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveCalendar, type CalendarBucket } from '../resolve';
import type { CalendarViewBlock } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';
import { DatabaseMeta, RowName, Tags } from './RowParts';

/** The dates a part of the agenda shows before it is asked for the rest. */
const SHOWN = 8;

function Bucket({ bucket, databaseId }: { bucket: CalendarBucket; databaseId: string }) {
  const [all, setAll] = useState(false);
  const entries = all ? bucket.entries : bucket.entries.slice(0, SHOWN);
  const more = bucket.entries.length - entries.length;
  return (
    <section aria-label={bucket.label} data-bucket={bucket.key} className="flex flex-col gap-1">
      {/* Overdue is the one that waits on you. */}
      <h4 className={cn('text-xs font-medium', bucket.key === 'overdue' ? 'text-accent-500' : 'text-muted-foreground')}>{bucket.label}</h4>
      <ul className="flex flex-col">
        {entries.map((e) => (
          <li key={e.id} data-row-id={e.id} className="relative flex min-w-0 items-center gap-3 py-1.5 max-md:min-h-11">
            <time dateTime={e.day} className="w-24 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
              {e.dayLabel}
            </time>
            <RowName covers databaseId={databaseId} rowId={e.id} className="flex-1 text-sm font-normal text-foreground">
              {e.title}
            </RowName>
            {e.badge && (
              <span className="inline-flex max-sm:hidden">
                <Tags onCard tags={[e.badge]} />
              </span>
            )}
            {/* A phone's width goes to the title: the part it is in and its date already say when. */}
            <span className="w-20 shrink-0 text-right text-xs text-muted-foreground max-sm:hidden">{e.relative}</span>
          </li>
        ))}
      </ul>
      {more > 0 && (
        <Button size="sm" variant="ghost" className="-ml-2 self-start" onClick={() => setAll(true)}>
          {`Show ${more} more`}
        </Button>
      )}
    </section>
  );
}

/** Upcoming dates as an agenda: overdue, today, the next 7 days and later. Renewals, deadlines, bills. */
export function CalendarView({ block }: { block: CalendarViewBlock }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveCalendar(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  return (
    <BlockFrame
      blockId={block.id}
      kind="calendar_view"
      title={data.title ?? data.databaseName}
      meta={
        <DatabaseMeta databaseId={block.databaseId} name={data.databaseName}>
          {`By ${data.dateName.toLowerCase()}`}
        </DatabaseMeta>
      }
    >
      {r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />}
      {data.count === 0 ? (
        <EmptyLine>Nothing coming up.</EmptyLine>
      ) : (
        <div className="flex flex-col gap-3">
          {data.buckets.map((bucket) => (
            <Bucket key={bucket.key} bucket={bucket} databaseId={block.databaseId} />
          ))}
        </div>
      )}
    </BlockFrame>
  );
}
