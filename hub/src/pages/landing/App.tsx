import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { clamp, rest, turnInks } from '@/print';
import { usePrint } from '@/print/react';
import { isPhone, useHome } from './home';
import { Icon, Mark, type IconName } from './icons';
import type { Glide } from './Inside';
import { rove } from './roving';
import { Still } from './stills';
import { panelInksOf } from './themes';
import { ASKS, BOT, RUNNING, viewsFor, type Ask, type Row, type View, type ViewName } from './views';

/* The app, working, with sample data. It is drawn as the real one is (hub/src/world): the rail, Today with its print, a list
   beside a sheet, and a project in its own colours. */

function Face({ face }: { face: string }) {
  const icon: IconName | null = face === BOT ? 'ais' : face === 'docs' || face === 'today' ? face : null;
  return (
    <span className="av" data-face={icon ? face : undefined} aria-hidden="true">
      {icon ? <Icon name={icon} /> : face}
    </span>
  );
}

/** Where the focus goes when what was pressed goes away: the first of these that shows. */
const NEXT = ['.picks button', '.index [aria-current]', '.back'];

const COUNT = ['Nothing needs', 'One thing needs', 'Two things need', 'Three things need'];

function Answers({ ask, all, onAnswer }: { ask: Ask; all?: boolean; onAnswer: (ask: Ask, then: string) => void }) {
  return (
    <div className="picks">
      {ask.answers
        .filter(({ later }) => all || !later)
        .map(({ say, then }) => (
          <button
            key={say}
            type="button"
            aria-label={all ? undefined : `${say}: ${ask.name}`}
            onClick={() => onAnswer(ask, then)}
          >
            {say}
          </button>
        ))}
    </div>
  );
}

function Today({
  waiting,
  onAnswer,
  onAgain,
}: {
  waiting: Ask[];
  onAnswer: (ask: Ask, then: string) => void;
  onAgain: () => void;
}) {
  return (
    <>
      <div className="meta">Tuesday afternoon</div>
      <h3>
        {COUNT[waiting.length]} you<i>.</i>
      </h3>
      {waiting.length ? (
        <ul className="asks">
          {waiting.map((ask) => (
            <li key={ask.id}>
              <div>
                <b>{ask.name}</b>
                <small>{ask.more}</small>
              </div>
              <Answers ask={ask} onAnswer={onAnswer} />
            </li>
          ))}
        </ul>
      ) : (
        <div className="clear">
          <p>Your AIs are getting on with it.</p>
          <div className="picks">
            <button type="button" onClick={onAgain}>
              Start again
            </button>
          </div>
        </div>
      )}
      <div className="running">
        <b>Right now</b>
        {RUNNING.map(({ name, who }) => (
          <div key={who}>
            <Face face={BOT} />
            <span>{name}</span>
            <small>{who}</small>
          </div>
        ))}
      </div>
    </>
  );
}

function Sheet({ row, children }: { row: Row; children?: React.ReactNode }) {
  const { from, title, end, text, writing, working, said, facts, say } = row.page;
  return (
    <>
      <div className="body">
        {from && (
          <div className="from">
            <Face face={row.face} />
            <span>
              <b>{from[0]}</b> {from[1]}
            </span>
          </div>
        )}
        <h3>
          {title}
          <i>{end ?? '.'}</i>
        </h3>
        {text?.map((line) => (
          <p key={line}>{line}</p>
        ))}
        {writing && (
          <p>
            <mark>{writing.text}</mark>
            <span className="writer">{writing.who}</span>
          </p>
        )}
        {working && (
          <div className="working">
            <b>
              <Icon name="ais" />
              {working.who} is working
            </b>
            {working.steps.map(([at, did]) => (
              <div key={at}>
                <time>{at}</time>
                {did}
              </div>
            ))}
          </div>
        )}
        {said?.map(([face, who, at, words]) => (
          <div key={words} className="home-msg">
            <Face face={face} />
            <div>
              <b>{who}</b>
              <small>{at}</small>
              <p>{words}</p>
            </div>
          </div>
        ))}
        {facts && (
          <div className="rows">
            {facts.map(([name, value, hot]) => (
              <div key={name}>
                <b>{name}</b>
                <span data-hot={hot}>{value}</span>
              </div>
            ))}
          </div>
        )}
        {children}
      </div>
      {say && (
        <div className="say-it" aria-hidden="true">
          {say}
          <span>
            <Icon name="send" />
          </span>
        </div>
      )}
    </>
  );
}

/** The print behind Today. It comes together the first time it is seen, then drifts, and warms when nothing is left to answer. */
function useToday(shown: boolean, clear: boolean, host: RefObject<HTMLDivElement | null>) {
  const { loop, theme } = useHome();
  const [inks] = useState(() => turnInks(panelInksOf('mixed')));
  const come = useRef(0);
  const lit = useRef(0);
  const { wake } = usePrint(loop, host, 'mark', (print, tick) => {
    if (!shown) return false;
    const { width, height } = print;
    const phone = isPhone(width);
    const { inks: now, turning } = inks.at(tick.now);
    come.current = clamp(come.current + tick.dt / 1400);
    const to = Number(clear);
    lit.current = clamp(
      lit.current + Math.sign(to - lit.current) * (tick.dt / 700),
      Math.min(to, lit.current),
      Math.max(to, lit.current),
    );
    const drawn = print.draw(
      rest(now, {
        width,
        height,
        time: tick.time,
        reveal: come.current,
        // Beside the words, and over the edge where the panel is narrow.
        at: phone ? [0.5, 0.7] : [Math.max(0.785, 0.6 + (30 + height * 0.41) / width), 0.5],
        zoom: phone ? width * 0.0042 : height * 0.0041,
        cell: phone ? 6 : 7,
        spread: height * (phone ? 0.42 : 0.56),
        heat: 0.92 + 0.28 * lit.current,
      }),
    );
    if (!drawn) come.current = 0;
    return turning || (drawn && come.current < 1) || lit.current !== to || 'drift';
  });
  useEffect(() => {
    inks.to(panelInksOf(theme), performance.now());
  }, [inks, theme]);
  useEffect(wake, [wake, theme, shown, clear]);
}

export const App = memo(function App({ glide }: { glide: Glide }) {
  const { live } = useHome();
  const views = useMemo(() => viewsFor(live), [live]);
  const names = ['today', ...Object.keys(views)] as ViewName[];
  const [view, setView] = useState<ViewName>('today');
  const [open, setOpen] = useState<Partial<Record<ViewName, string>>>({});
  const [read, setRead] = useState<ReadonlySet<string>>(new Set());
  const [settled, setSettled] = useState<ReadonlySet<string>>(new Set());
  const [said, setSaid] = useState('');
  const id = useId();
  const stage = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const refocus = useRef<string[]>([]);
  /** On a phone a list and what is open from it take turns. */
  const [deep, setDeep] = useState(false);

  const waiting = ASKS.filter((ask) => !settled.has(ask.id));
  useToday(view === 'today', !waiting.length, host);
  const go = (to: ViewName) => {
    setView(to);
    setDeep(false);
    setSaid('');
  };
  const answer = (ask: Ask, then: string) => {
    glide.mark();
    refocus.current = [...NEXT];
    setSettled((before) => new Set(before).add(ask.id));
    setSaid(then);
  };
  const again = () => {
    refocus.current = [...NEXT];
    setSettled(new Set());
    setSaid('');
  };
  // What was pressed has gone, so the focus goes on to what took its place.
  useLayoutEffect(() => {
    glide.play();
    for (const what of refocus.current.splice(0)) {
      const next = stage.current!.querySelector<HTMLElement>(what);
      next?.focus({ preventScroll: true });
      if (next && next === document.activeElement) break;
    }
  }, [glide, settled, deep]);

  const shown: View | null = view === 'today' ? null : views[view];
  const groups =
    shown?.groups
      .map((group) => ({ ...group, rows: group.rows.filter((row) => !settled.has(row.id)) }))
      .filter((group) => group.rows.length) ?? [];
  const rows = groups.flatMap((group) => group.rows);
  const row = rows.find((r) => r.id === open[view]) ?? rows[0];
  const ask = view === 'inbox' ? waiting.find((a) => a.id === row.id) : undefined;

  return (
    <div className="app" data-view={view} data-clear={!waiting.length || undefined}>
      <div ref={host} className="print" aria-hidden="true">
        <Still of="app" />
      </div>
      <div className="parts">
        <Mark />
        <div role="tablist" aria-label="Parts of KRNL OS">
          {names.map((name, i) => {
            const label = name === 'today' ? 'Today' : views[name].name;
            return (
              <button
                key={name}
                type="button"
                role="tab"
                id={`${id}${name}`}
                aria-selected={name === view}
                aria-controls={`${id}page`}
                tabIndex={name === view ? 0 : -1}
                data-waiting={(name === 'inbox' && waiting.length > 0) || undefined}
                onClick={() => go(name)}
                onKeyDown={(e) => rove(e, i, names.length, (n) => go(names[n]))}
              >
                <Icon name={name} />
                <span>{label}</span>
              </button>
            );
          })}
        </div>
        <div className="pins" aria-hidden="true">
          <span>C</span>
          <span>V</span>
          <span>W</span>
        </div>
        <div className="tools" aria-hidden="true">
          <Icon name="search" />
          <Icon name="tune" />
        </div>
      </div>
      <div
        ref={stage}
        className="stage-in"
        role="tabpanel"
        id={`${id}page`}
        aria-labelledby={`${id}${view}`}
        data-look={shown?.look}
        data-deep={deep || undefined}
      >
        {!shown ? (
          <div className="greet">
            <Today waiting={waiting} onAnswer={answer} onAgain={again} />
          </div>
        ) : (
          <>
            {shown.look === 'project' && (
              <div className="band" aria-hidden="true">
                <b>
                  ClipBubble<i>.</i>
                </b>
                <span>Now</span>
                <span data-on="">Issues</span>
                <span>Docs</span>
                <span>Chat</span>
              </div>
            )}
            <div className="index">
              <strong aria-hidden="true">{shown.name}</strong>
              {groups.map((group) => (
                <div key={view + group.name} role="group" aria-label={group.name}>
                  <h4 aria-hidden="true">
                    {group.name}
                    <span>{group.rows.length}</span>
                  </h4>
                  {group.rows.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      aria-current={r === row || undefined}
                      onClick={() => {
                        setOpen((before) => ({ ...before, [view]: r.id }));
                        setRead((before) => new Set(before).add(view + r.id));
                        // Only a phone shows the way back, so only there does the focus move.
                        refocus.current = ['.back'];
                        setDeep(true);
                      }}
                    >
                      {shown.look === 'beside' ? <Face face={r.face} /> : <u data-state={r.face} />}
                      {shown.look === 'project' && <code>{r.id}</code>}
                      <span>
                        <b>{r.name}</b>
                        <small>{r.more}</small>
                      </span>
                      {r.unread && !read.has(view + r.id) && <em aria-label="Unread" role="img" />}
                    </button>
                  ))}
                </div>
              ))}
            </div>
            <div className="page" key={view + row.id}>
              <button
                type="button"
                className="back"
                onClick={() => {
                  refocus.current = ['.index [aria-current]'];
                  setDeep(false);
                }}
              >
                <Icon name="back" />
                {shown.name}
              </button>
              {shown.look === 'project' && <div className="meta">{row.id}</div>}
              <Sheet row={row}>{ask && <Answers ask={ask} all onAnswer={answer} />}</Sheet>
            </div>
          </>
        )}
      </div>
      <p className="said" role="status">
        {said && <span key={said}>{said}</span>}
      </p>
    </div>
  );
});
