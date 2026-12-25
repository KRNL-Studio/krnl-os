import { aiName } from '@/lib/aiName';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FunctionReturnType } from 'convex/server';
import { useConvex, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { format, parseISO, startOfTomorrow, subDays } from 'date-fns';
import { MousePointer2 } from 'lucide-react';
import { api, type Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { DateField } from '@/components/DateField';
import { ListSkeleton } from '@/components/ui/skeleton';
import { SegmentedControl } from '@/components/ui/segmented';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { useWorkspace } from '@/shell/workspace';
import { usePrintLevel } from '@/theme/useLook';
import { reveal } from '@/lib/reveal';
import { errorText } from '@/lib/errors';
import { byAI, count, dateKey, monthDays, ridge, targetOf, visibleToFilter, type Who } from './days';
import { SupportHistoryLink } from './SupportHistory';
import './activity-chart.css';

const filters = (['Everyone', 'People', 'AIs'] as const).map((value) => ({ value, label: value }));

/** Keep the open day live. Read the rest once per selection so that a chat message never rescans the month. */
function useMonth(workspaceId: Id<'workspaces'>, date: string, timeZone: string) {
  const client = useConvex();
  const [snapshot, setSnapshot] = useState<{ month: string; timeZone: string; days: Map<string, number[]> }>();
  const [failure, setFailure] = useState<{ date: string; message: string }>();
  const [retry, again] = useState(0);
  const month = date.slice(0, 7);
  useEffect(() => {
    let closed = false;
    void client.query(api.today.month, { workspaceId, month, timeZone }).then(
      ({ days }: FunctionReturnType<typeof api.today.month>) => {
        if (closed) return;
        setSnapshot({ month, timeZone, days: new Map(days.map((d) => [d.date, d.counts])) });
        setFailure(undefined);
      },
      (e) => {
        if (!closed) setFailure({ date, message: errorText(e) });
      },
    );
    return () => {
      closed = true;
    };
  }, [client, workspaceId, date, month, timeZone, retry]);
  return {
    totals: snapshot?.month === month && snapshot.timeZone === timeZone ? snapshot.days : undefined,
    failure: failure?.date === date ? failure.message : undefined,
    retry: () => again((i) => i + 1),
  };
}

function useToday() {
  const [today, setToday] = useState(() => dateKey(new Date()));
  useEffect(() => {
    const update = () => setToday(dateKey(new Date()));
    const timer = setTimeout(update, +startOfTomorrow() - Date.now());
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [today]);
  return today;
}

function HistoryTools({ base }: { base: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 py-3">
      <nav aria-label="Private history" className="flex flex-wrap gap-2">
        <Button variant="secondary" render={<Link to={base + '/history/sessions'} />}>
          Sessions and import
        </Button>
        <Button variant="ghost" render={<Link to={base + '/history/map'} />}>
          Map
        </Button>
      </nav>
      <SupportHistoryLink />
    </div>
  );
}

export function Activity() {
  const w = useWorkspace();
  return (
    <PanelBoundary label="day" header={<HistoryTools base={'/w/' + w.workspace._id} />}>
      <Calendar />
    </PanelBoundary>
  );
}

function Calendar() {
  const w = useWorkspace();
  const today = useToday();
  const [picked, pick] = useState('');
  const date = picked || today;
  const [who, filter] = useState<Who>('Everyone');
  const [invalid, warn] = useState(false);
  const month = date.slice(0, 7);
  const dates = useMemo(() => monthDays(month, today), [month, today]);
  const base = '/w/' + w.workspace._id;
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const selected = useQuery(api.today.day, { workspaceId: w.workspace._id, date, timeZone });
  const { totals, failure, retry } = useMonth(w.workspace._id, date, timeZone);
  const days = useMemo(
    () => dates.map((d) => (d === date && selected ? selected.buckets.map((b) => b.count) : totals && (totals.get(d) ?? []))),
    [selected, date, dates, totals],
  );
  const moments = selected?.moments.filter((m) => visibleToFilter(m, who));
  const choose = (day: string) => {
    const bad = !!day && (day > today || day < dateKey(subDays(parseISO(today), 399)));
    warn(bad);
    if (!bad) pick(day === today ? '' : day);
  };
  return (
    <div className="activity" data-surface="frame">
      <div className="activity-calendar">
        <h2>
          {format(parseISO(date), 'MMMM')}
          <span>.</span>
        </h2>
        <Ridges days={days} dates={dates} date={date} choose={choose} />
      </div>
      <div data-surface="page" aria-hidden className="sheet-paper activity-paper" />
      <div data-surface="page" className="activity-sheet">
        <h1>{format(parseISO(date), 'EEEE d')}</h1>
        <div className="activity-controls">
          <SegmentedControl aria-label="Who" items={filters} value={who} onValueChange={filter} />
          <DateField aria-label="Pick a day" look="picker" value={date} onChange={choose} />
        </div>
        {invalid && <p role="alert">Choose a date in the last 400 days.</p>}
        {failure && (
          <p role="alert">
            {failure}{' '}
            <Button variant="ghost" onClick={retry}>
              Try again
            </Button>
          </p>
        )}
        {!selected && !failure && <ListSkeleton rows={3} columns={[]} />}
        {moments && !moments.length && (
          <p className="my-5 text-muted-foreground">
            {selected && count(selected.buckets.map((b) => b.count)) ? 'No matching highlights for this day.' : 'No activity on this day.'}
          </p>
        )}
        <ul aria-label="Highlights">
          {moments?.map((m) => {
            const { actor } = m;
            const title = aiName(m.title);
            const name = aiName(actor.name);
            const project = w.projects.find((p) => p.project._id === m.projectId)?.project.name;
            const href = targetOf(base, m);
            const line = (
              <>
                <span aria-hidden className="activity-face" data-ai={byAI(actor) || undefined}>
                  {byAI(actor) ? <MousePointer2 /> : Array.from(actor.name)[0]}
                </span>
                <span>
                  {title.startsWith(name) ? (
                    <>
                      <b>{name}</b>
                      {title.slice(name.length)}
                    </>
                  ) : (
                    title
                  )}
                  <small>
                    {project && project + ', '}
                    {format(m.at, 'HH:mm')}
                  </small>
                </span>
              </>
            );
            return <li key={m.id}>{href ? <Link to={href}>{line}</Link> : <div>{line}</div>}</li>;
          })}
        </ul>
        {selected?.moreMoments && <p>Only the latest highlights are shown.</p>}
        {(selected || failure) && <HistoryTools base={base} />}
      </div>
    </div>
  );
}

function Ridges({
  days,
  dates,
  date,
  choose,
}: {
  days: (number[] | undefined)[];
  dates: string[];
  date: string;
  choose: (date: string) => void;
}) {
  const plain = usePrintLevel() === 'off';
  const current = useRef<HTMLLIElement>(null);
  useEffect(() => reveal(current.current), [date, plain]);
  const list = useRef<HTMLOListElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (plain || !list.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const label = parseFloat(getComputedStyle(entry.target).getPropertyValue('--label'));
      setWidth(Math.floor(entry.contentRect.width - label));
    });
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [plain]);
  const chart = useMemo(() => {
    const max = Math.max(...days.map((d) => (d ? count(d) : 0)));
    // All rows use the same span. Leave breathing room on either side of the active hours.
    const active = days.flatMap((day) => day?.flatMap((n, i) => (n ? [i] : [])) ?? []);
    const start = Math.max(0, Math.min(...active) - 6);
    const end = Math.max(...active) + 7;
    return dates.map((key, i) => {
      const counts = days[i];
      const amount = counts && count(counts);
      const depth = 1 - i / (2 * Math.max(1, dates.length - 1));
      const dots = !plain && counts && width > 0 ? ridge(counts.slice(start, end), max, width, depth) : undefined;
      return { key, amount, depth, dots, share: amount && (amount / max) * 100, label: format(parseISO(key), 'EEE d') };
    });
  }, [days, dates, plain, width]);
  return (
    <ol ref={list} className="activity-ridges" data-bars={plain || undefined} aria-label="Changes per day">
      {chart.map(({ key, amount, share, dots, label, depth }, i) => {
        return (
          <li
            key={key}
            ref={date === key ? current : undefined}
            style={{ flexGrow: depth, zIndex: date === key ? chart.length + 1 : chart.length - i }}
          >
            <Button
              variant="ghost"
              aria-current={date === key || undefined}
              onClick={() => choose(key)}
              aria-label={label + (amount === undefined ? '' : ', ' + amount + (amount === 1 ? ' change' : ' changes'))}
            >
              <span>{label}</span>
              {amount !== undefined &&
                (plain ? (
                  <>
                    <span className="activity-bar">
                      <i style={{ width: share + '%' }} />
                    </span>
                    {amount}
                  </>
                ) : (
                  dots && (
                    <svg aria-hidden viewBox={`0 0 ${width} ${dots.height}`}>
                      <path fill="var(--background)" d={dots.ground} />
                      <g stroke="currentColor" strokeLinecap="round" strokeDasharray={`0 ${dots.cell}`} fill="none">
                        {dots.columns.map((path, band) => path && (
                          <path key={band} d={path} strokeWidth={dots.cell * (date === key ? 0.93 : [0.78, 0.58, 0.34][band])} />
                        ))}
                      </g>
                    </svg>
                  )
                ))}
            </Button>
          </li>
        );
      })}
    </ol>
  );
}
