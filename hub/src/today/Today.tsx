import { Suspense, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Link } from 'react-router';
import { api, type TodayDay, type TodayMoment } from '../../shared/api';
import { askOf, type Run } from '@/agents/model';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { aiName } from '@/lib/aiName';
import { clock, longDay } from '@/lib/dates';
import { useMinute } from '@/lib/useMinute';
import { FirstDay } from '@/lib/lazyPages';
import { Avatar } from '@/shell/Avatar';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { usePrintLevel } from '@/theme/useLook';
import { useDevice } from '@/world/device';
import { RIDES } from '@/world/lamps';
import { beside } from '@/world/places';
import { gather, type Scene } from '@/world/stage';
import { useScene } from '@/world/useScene';
import { Asks } from './Asks';
import { useAsks, type Ask } from './askModel';
import { Day } from './Day';
import { isNewHere } from './firstDayModel';
import { countBy, DAYS_KEPT, momentAt, quarterOf } from './dayModel';
import { useLooking } from './useDay';
import './today-page.css';

/* The start of the day: how many things need this person, the first three of them, and the day so far under it. */

/** The rest are one click away, in the Inbox. */
const SHOWN = 3;
type Lamps = NonNullable<Scene['lamps']>;
const NONE: Lamps = [];
const NUMBERS = ['Nothing', 'One thing', 'Two things', 'Three things', 'Four things', 'Five things', 'Six things', 'Seven things', 'Eight things', 'Nine things'];
const needs = (n: number) => `${NUMBERS[n] ?? `${n} things`} need${n > 1 ? '' : 's'} you`;
const stop = (words: string) => words.replace(/[\s.…]+$/, '');

export function Today() {
  const now = useMinute();
  const { asks, answer } = useAsks();
  const [near, setNear] = useState(false);
  const { day, back, at, move, turn } = useLooking(now, near);
  const moment = at === null || !day ? undefined : momentAt(day.moments, at);
  const words = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const w = useWorkspace();
  const lamps = useLamps();
  // The AIs at work are said in words where no print shows them.
  const plain = usePrintLevel() === 'off';
  const said = useDevice().state === 'picture' || plain;
  const count = asks?.length;
  const rows = at === null && (count !== 0 || isNewHere(w, now) || (said && lamps.length > 0));
  useTodayScene(words, rows, day, moment, at === null ? lamps : NONE);

  // The last thing was just answered: a moment worth marking.
  const before = useRef(count);
  useEffect(() => {
    if (before.current && count === 0) gather();
    before.current = count;
  }, [count]);

  const shownDay = longDay(at === null || !day ? now : day.startsAt).replace(/ \d{4}$/, '');
  const goBack = () => {
    move(null);
    strip.current?.querySelector<HTMLElement>('[role=slider]')?.focus();
  };
  return (
    <div className="today" data-past={at === null ? undefined : ''} onPointerEnter={() => setNear(true)} onFocus={() => setNear(true)}>
      <div ref={words} className="today-words" aria-busy={!asks || undefined}>
        <div className="today-when">
          <When moment={moment} date={shownDay} past={back > 0} />
          {day && (
            <span>
              {back < DAYS_KEPT && (
                <Hint label="The day before">
                  <Button variant="ghost" size="icon-sm" aria-label="The day before" onClick={() => turn(-1)}>
                    <ChevronLeft aria-hidden />
                  </Button>
                </Hint>
              )}
              {back > 0 && (
                <Hint label="The day after">
                  <Button variant="ghost" size="icon-sm" aria-label="The day after" onClick={() => (back > 1 ? turn(1) : move(null))}>
                    <ChevronRight aria-hidden />
                  </Button>
                </Hint>
              )}
            </span>
          )}
        </div>
        {at !== null && day ? (
          <Then day={day} at={at} moment={moment} goBack={goBack} />
        ) : asks ? (
          <Now asks={asks} answer={answer} now={now} />
        ) : (
          <Waiting />
        )}
        {at === null && <AtWork ais={lamps} seen={said} />}
      </div>
      <div ref={strip} className="today-day">
        {day && <Day day={day} name={shownDay} now={now} at={at} onMove={move} onTurn={turn} />}
      </div>
    </div>
  );
}

function When({ moment, date, past }: { moment?: TodayMoment; date: string; past: boolean }) {
  const { workspace, projects } = useWorkspace();
  const project = projects.find((p) => p.project._id === moment?.projectId)?.project;
  if (!project) return <time>{date}</time>;
  return (
    <>
      <Link to={`/w/${workspace._id}/p/${project._id}`}>{project.name}</Link>
      {past && <time>{date}</time>}
    </>
  );
}

function Now({ asks, answer, now }: { asks: Ask[]; answer: ReturnType<typeof useAsks>['answer']; now: number }) {
  const w = useWorkspace();
  const shown = useMemo(() => asks.slice(0, SHOWN), [asks]);
  const more = asks.length - shown.length;
  const heading = (
    <h1>
      {needs(asks.length)}
      <i>.</i>
    </h1>
  );
  if (!asks.length && isNewHere(w, now))
    return (
      <Suspense fallback={<Waiting />}>
        <FirstDay now={now} waiting={<Waiting />} done={heading} />
      </Suspense>
    );
  return (
    <>
      {heading}
      <Asks asks={shown} answer={answer} />
      {more > 0 && (
        <Link className="today-more" to={`/w/${w.workspace._id}/inbox`}>
          {more} more in your Inbox
        </Link>
      )}
    </>
  );
}

/** Where the thing that happened can be opened. */
function openerOf(base: string, { target, projectId }: TodayMoment) {
  const inside = projectId ? `${base}/p/${projectId}` : base;
  if (target.type === 'issue') return projectId ? { to: `${inside}/issues/${target.id}`, label: 'Open the issue' } : undefined;
  if (target.type === 'doc') return { to: `${inside}/docs/${target.id}`, label: 'Open the doc' };
  if (target.type === 'run') return { to: `${base}/agents?run=${target.id}`, label: 'Open the run' };
  return { to: `${base}/inbox`, label: 'Open the Inbox' };
}

function Then({ day, at, moment, goBack }: { day: TodayDay; at: number; moment?: TodayMoment; goBack: () => void }) {
  const { workspace } = useWorkspace();
  const opener = moment && openerOf(`/w/${workspace._id}`, moment);
  const count = countBy(day, at);
  const words = moment ? stop(aiName(moment.title)) : count ? `${count} ${count === 1 ? 'change' : 'changes'} by ${clock(quarterOf(day, at))}` : 'Nothing yet';
  return (
    <>
      <h1 data-long={words.length > 64 || undefined}>
        {words}
        <i>.</i>
      </h1>
      <div className="today-acts">
        {opener && (
          <Button variant="secondary" render={<Link to={opener.to} />}>
            {opener.label}
          </Button>
        )}
        <Button variant="secondary" onClick={goBack}>
          Back to now
        </Button>
      </div>
    </>
  );
}

function Waiting() {
  const late = useSkeletonDelay(true);
  return <div className="today-waiting" data-late={late || undefined} aria-hidden />;
}

/** One AI at work, with the name of its issue, or the words it was given. */
function useLamp(run: Run | undefined, i: number) {
  const issueId = run?.run.task ? undefined : run?.run.issueId;
  const title = useQuery(api.issues.get, issueId ? { issueId } : 'skip')?.issue.title;
  const id = run?.run._id;
  const name = run && aiName(run.agent.name);
  const task = run && askOf(run.run, title);
  return useMemo(() => (id && name ? [{ ...RIDES[i], id, name, task }] : []), [id, name, task, i]);
}

/** The AIs that are really at work. */
function useLamps(): Lamps {
  const { workspace } = useWorkspace();
  const runs = useQuery(api.runs.list, { workspaceId: workspace._id });
  const working = useMemo(() => (runs ?? []).filter((r) => r.run.status === 'running'), [runs]);
  const one = useLamp(working[0], 0);
  const two = useLamp(working[1], 1);
  const three = useLamp(working[2], 2);
  return useMemo(() => [...one, ...two, ...three], [one, two, three]);
}

/** The AIs at work, in words. They are always there for a screen reader. */
function AtWork({ ais, seen }: { ais: Lamps; seen: boolean }) {
  const { workspace } = useWorkspace();
  if (!ais.length) return null;
  return (
    <section className={seen ? 'today-working' : 'sr-only'} aria-label="Right now">
      <h2>Right now</h2>
      <ul>
        {ais.map(({ id, name, task }) => (
          <li key={id}>
            {seen ? (
              <Link to={`/w/${workspace._id}/agents?run=${id}`}>
                <Avatar name={name} agent />
                <b>{task}</b>
                <small>{name}</small>
              </Link>
            ) : (
              `${name}: ${task}`
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

const PRINTS_AHEAD = 8;

/** The print beside the words, or above them on a phone, in the colour of what is on show. */
function useTodayScene(words: React.RefObject<HTMLDivElement | null>, rows: boolean, day: TodayDay | undefined, moment: TodayMoment | undefined, lamps: Lamps) {
  const phone = useIsMobile();
  const { projects } = useWorkspace();
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const el = words.current;
    const page = el?.parentElement;
    if (!page || !phone) return;
    const measure = () => setTop(Math.round(el.offsetTop));
    const sizes = new ResizeObserver(measure);
    for (const part of [page, ...page.children]) sizes.observe(part);
    measure();
    return () => sizes.disconnect();
  }, [words, phone]);
  const entry = projects.find((p) => p.project._id === moment?.projectId)?.project;
  const [name, colour] = [entry?.name, entry?.color];
  // The words come first and the colours a frame later. A quick hand leaves out the projects it only passes.
  const project = useDeferredValue(useMemo(() => (name && colour ? { name, colour } : null), [name, colour]));
  const place = useMemo(() => beside(phone ? top : 0, rows), [phone, top, rows]);
  // Going back over the day passes through its projects, so their prints are made before anyone does.
  const passed = [...new Set(day?.moments.map((m) => m.projectId))].slice(0, PRINTS_AHEAD);
  const names = passed.flatMap((id) => projects.find((p) => p.project._id === id)?.project.name ?? []).join('\n');
  const soon = useMemo(() => (names ? names.split('\n') : undefined), [names]);
  useScene({ project, place, soon, lamps });
}
