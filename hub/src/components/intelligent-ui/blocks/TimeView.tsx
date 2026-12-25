import { useMemo, useState, type ReactNode } from 'react';
import { calendarDay } from '@/lib/dates';
import { useMinute } from '@/lib/useMinute';
import { AskedFor } from '../Answered';
import { useIntelligentUi } from '../context';
import { useDay } from '../day';
import { Clock, Days } from '../draw/Clock';
import { timeOf, resolveTimes, timeAsks, toMoment, type Spell, type TimeData, type TimeMark } from '../resolve';
import type { TimeViewBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { DayStep } from './DayStep';
import { Source } from './RowParts';

/** When things happen: one day as a clock, or the days of a month side by side. */
export function TimeView({ block }: { block: TimeViewBlock }) {
  const { resolve: ctx } = useIntelligentUi();
  const { day: picked, pick, onPick } = useDay();
  const day = block.shows === 'day' ? picked : ctx.today;
  const asks = useMemo(() => timeAsks(block, ctx, day), [block, ctx, day]);
  const resolve = useMemo(() => (b: TimeViewBlock, source: Parameters<typeof resolveTimes>[1], c: typeof ctx) => resolveTimes(b, source, c, day), [day]);
  return (
    <AskedFor asks={asks}>
      <BlockData block={block} resolve={resolve}>
        {(data, repairs) => (block.shows === 'day' ? <OneDay block={block} data={data} repairs={repairs} day={day} onDay={pick} /> : <ManyDays block={block} data={data} repairs={repairs} onDay={onPick} />)}
      </BlockData>
    </AskedFor>
  );
}

function OneDay({ block, data, repairs, day, onDay }: { block: TimeViewBlock; data: TimeData; repairs: ReactNode; day: string; onDay: (day: string) => void }) {
  const { resolve: ctx, onOpenRow } = useIntelligentUi();
  const [asked, ask] = useState<Spell | TimeMark | null>(null);
  const now = toMoment(useMinute(), ctx.timeZone);
  const shown = data.days[data.days.length - 1];
  const { main } = data;
  return (
    <BlockFrame blockId={block.id} kind="time_view" title={data.title ?? data.databaseName} aside={<DayStep day={day} today={ctx.today} onDay={onDay} />}>
      {repairs}
      <Clock
        spells={shown.spells}
        marks={shown.marks}
        now={now?.day === shown.day ? now.minute : undefined}
        onAsk={ask}
        onOpen={onOpenRow && ((what) => onOpenRow(what.databaseId, what.id))}
      >
        {asked ? (
          <>
            <b className="ui-clock-ask">{asked.title}</b>
            <small>{asked.says}</small>
          </>
        ) : main ? (
          <>
            <b>
              {/* The letters after the figures are smaller than they are. */}
              {main.formatted.split(' ').map((part, i) => (/\d/.test(part) ? part : <i key={i}>{part[0]}</i>))}
            </b>
            <small>{main.name.toLowerCase()}</small>
          </>
        ) : (
          <small>{shown.marks.length ? '' : 'Nothing here yet'}</small>
        )}
      </Clock>
    </BlockFrame>
  );
}

function ManyDays({ block, data, repairs, onDay }: { block: TimeViewBlock; data: TimeData; repairs: ReactNode; onDay?: (day: string) => void }) {
  const { target } = data;
  const days = useMemo(() => data.days.map((d) => d.spells), [data.days]);
  return (
    <BlockFrame
      blockId={block.id}
      kind="time_view"
      title={data.title ?? data.databaseName}
      aside={
        <Source block={block} adds={false} name={data.databaseName}>
          {target && <span>{`Lines at ${timeOf(target.from)} and ${timeOf(target.to)}`}</span>}
        </Source>
      }
    >
      {repairs}
      {days.some((d) => d.length) ? (
        <Days
          label={`${data.title ?? data.databaseName}, ${days.length} days`}
          days={days}
          target={target}
          onPick={onDay && ((i) => onDay(data.days[i].day))}
          say={(i) => `${calendarDay(data.days[i].day, 'tick')}: ${data.days[i].spells.map((s) => s.says).join(', ') || 'nothing entered'}`}
        />
      ) : (
        <EmptyLine>Nothing here yet.</EmptyLine>
      )}
    </BlockFrame>
  );
}
