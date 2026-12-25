import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { resolveCalendar, type CalendarData, type CalendarBucket } from '../resolve';
import type { CalendarViewBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame } from './BlockFrame';
import { NoRows, Press, RowName, Source, Tags } from './RowParts';

/** The dates a part of the agenda shows before it is asked for the rest. */
const SHOWN = 8;

function Bucket({ bucket, blockId, databaseId, alone }: { bucket: CalendarBucket; blockId: string; databaseId: string; alone: boolean }) {
  const [all, setAll] = useState(false);
  const entries = all ? bucket.entries : bucket.entries.slice(0, SHOWN);
  const more = bucket.entries.length - entries.length;
  return (
    <section aria-label={bucket.label} data-bucket={bucket.key}>
      {/* Overdue is the one that waits on you. "Later" says nothing when there is nothing sooner. */}
      {!(alone && bucket.key === 'later') && <h4 className={cn(bucket.key === 'overdue' && 'text-accent-500')}>{bucket.label}</h4>}
      <ul className="ui-rows">
        {entries.map((e, i) => (
          <li key={e.id} data-row-id={e.id} data-same-day={entries[i - 1]?.day === e.day || undefined}>
            <time dateTime={e.day}>{e.short}</time>
            <div className="ui-who">
              <RowName covers databaseId={databaseId} rowId={e.id}>
                {e.title}
              </RowName>
            </div>
            <div className="ui-ends">
              {e.badge && (
                <span className="inline-flex max-sm:hidden">
                  <Tags tags={[e.badge]} />
                </span>
              )}
              <span className="ui-end">{e.time ?? e.relative}</span>
            </div>
            {e.press && <Press blockId={blockId} databaseId={databaseId} rowId={e.id} title={e.title} press={e.press} />}
          </li>
        ))}
      </ul>
      {more > 0 && (
        <Button size="sm" variant="ghost" className="mt-1 -ml-2" onClick={() => setAll(true)}>
          {`Show ${more} more`}
        </Button>
      )}
    </section>
  );
}

/** Upcoming dates as an agenda: overdue, today, the next 7 days and later. Renewals, deadlines, bills. */
export function CalendarView({ block }: { block: CalendarViewBlock }) {
  return (
    <BlockData block={block} resolve={resolveCalendar}>
      {(data, repairs) => <Calendar block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

function Calendar({ block, data, repairs }: { block: CalendarViewBlock; data: CalendarData; repairs: ReactNode }) {
  return (
    <BlockFrame
      blockId={block.id}
      kind="calendar_view"
      title={data.title ?? data.databaseName}
      aside={<Source block={block} name={data.databaseName} />}
    >
      {repairs}
      {data.count === 0 ? (
        <NoRows block={block}>Nothing coming up.</NoRows>
      ) : (
        data.buckets.map((bucket) => <Bucket key={bucket.key} bucket={bucket} blockId={block.id} databaseId={block.databaseId} alone={data.buckets.length === 1} />)
      )}
    </BlockFrame>
  );
}
