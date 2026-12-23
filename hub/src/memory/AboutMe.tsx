import { useCallback, useMemo, useRef, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Check, History, X } from 'lucide-react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { api, type AboutChange, type AboutLine, type AboutMe as Page } from '../../shared/api';
import { Hint } from '@/components/Hint';
import { PageBar } from '@/components/PageBar';
import { Button } from '@/components/ui/button';
import { MenuArea } from '@/components/ui/menu-area';
import { PageSkeleton } from '@/components/ui/skeleton';
import { useIsMobile } from '@/hooks/use-mobile';
import { errorText, toastError } from '@/lib/errors';
import { useMinute } from '@/lib/useMinute';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { AboutHistory } from './AboutHistory';
import { AboutReaders } from './AboutReaders';
import { Fact, NewFact } from './Fact';
import { rowsFor, sameRows, type Row } from './rows';
import { useAboutMe, useChangeLine, useDecide } from './useAboutMe';
import { askSaid, dayOf } from './words';
import './memory.css';

/**
 * About me: one page of facts that every AI connected as this person reads first. It belongs to the person, not to a workspace, and
 * only they and their AIs can read it until they share it. A line fades as it gets old, until somebody says it is still true.
 */
export function AboutMe() {
  const page = useAboutMe();
  const title = useRef<HTMLHeadingElement>(null);
  const [past, setPast] = useState(false);
  const late = useSkeletonDelay(!page);
  return (
    <div className="memory">
      <PageBar title="About me" under={title}>
        <Hint label="What changed">
          <Button variant="ghost" size="icon" aria-label="What changed" onClick={() => setPast(true)}>
            <History />
          </Button>
        </Hint>
      </PageBar>
      <article className="memory-page">
        <h1 ref={title}>
          About me<i>.</i>
        </h1>
        <p className="memory-lede">Every AI you use reads this first. Old lines fade until you check them.</p>
        {page ? <Lines page={page} /> : late && <PageSkeleton kind="doc" />}
      </article>
      {past && <AboutHistory onClose={() => setPast(false)} />}
    </div>
  );
}

function Lines({ page }: { page: Page }) {
  const now = useMinute();
  const client = useConvex();
  const change = useChangeLine();
  const undo = useMutation(api.aboutMe.undo);
  const touch = useIsMobile();
  const place = `about.${useWorkspace().me.userId}`;
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const [rows, setRows] = useState<Row[]>([]);
  const ids = useMemo(() => page.lines.map((line) => line.id), [page.lines]);
  const next = rowsFor(rows, ids, held);
  if (!sameRows(rows, next)) setRows(next);
  const lines = useMemo(() => new Map(page.lines.map((line) => [line.id, line])), [page.lines]);

  const onHold = useCallback(
    (row: string, on: boolean) =>
      setHeld((now) => {
        if (now.has(row) === on) return now;
        const next = new Set(now);
        if (on) next.add(row);
        else next.delete(row);
        return next;
      }),
    [],
  );
  const remove = async (line: AboutLine) => {
    await change({ change: 'remove', line: line.id });
    // Its place on the page is in the history, so the way back is to undo that change.
    const { page: made } = await client.query(api.aboutMe.history, { paginationOpts: { cursor: null, numItems: 1 } });
    if (made[0]?.kind !== 'remove' || made[0].before !== line.text) return;
    toast('Line removed', { duration: 8000, action: { label: 'Undo', onClick: () => void undo({ id: made[0].id }).catch(toastError) } });
  };

  return (
    <>
      <AboutReaders page={page} />
      {page.waiting.length > 0 && (
        <section data-guard className="memory-asks" aria-label="Waiting for you">
          {page.waiting.map((ask) => (
            <Ask key={ask.id} ask={ask} now={now} />
          ))}
        </section>
      )}
      <MenuArea
        className="memory-lines"
        itemsFor={(row) => {
          const line = lines.get(next.find((r) => r.key === row)?.id ?? '');
          return line
            ? [
                { id: 'true', label: 'Still true', icon: Check, onSelect: () => void change({ change: 'confirm', line: line.id }).catch(toastError) },
                { id: 'remove', label: 'Remove', icon: X, onSelect: () => void remove(line).catch(toastError) },
              ]
            : [];
        }}
      >
        <ol aria-label="About me">
          {next.map((row, at) => (
            <Fact
              key={row.key}
              row={row.key}
              place={place}
              line={row.gone ? undefined : lines.get(row.id)}
              at={at}
              longest={page.lineLimit}
              now={now}
              onHold={onHold}
              onChange={(kind, line, text) => change({ change: kind, line, text })}
              onRemove={remove}
            />
          ))}
          <NewFact place={place} ids={ids} longest={page.lineLimit} first={!page.lines.length && !touch} onAdd={(text) => change({ change: 'add', text })} />
        </ol>
      </MenuArea>
      {!page.lines.length && <p className="memory-note">Where you are, how you like to work, the words you use. A line can be as short as “I work mornings”.</p>}
      {page.used > page.limit * 0.8 && (
        <p className="memory-note">
          {page.used.toLocaleString('en-IN')} of {page.limit.toLocaleString('en-IN')} characters. Every AI reads all of it every time, so a short page serves you best.
        </p>
      )}
      <Others />
    </>
  );
}

/** What an AI wants to write, where it has to ask first. */
function Ask({ ask, now }: { ask: AboutChange; now: number }) {
  const decide = useDecide();
  const answer = (approve: boolean) => void decide({ id: ask.id, approve }).catch((e: unknown) => toast.error(errorText(e)));
  return (
    <article className="memory-ask">
      <p className="fact-said">
        {askSaid(ask)}, {dayOf(ask.at, now)}
      </p>
      {ask.before !== undefined && ask.before !== ask.after && <del className="fact-text">{ask.before}</del>}
      {ask.after !== undefined && <p className="fact-text">{ask.after}</p>}
      <div className="memory-answer">
        <Button onClick={() => answer(true)}>Approve</Button>
        <Button variant="secondary" onClick={() => answer(false)}>
          No
        </Button>
      </div>
    </article>
  );
}

/** Teammates who share theirs with this workspace. */
function Others() {
  const w = useWorkspace();
  const people = useQuery(api.aboutMe.shared, { workspaceId: w.workspace._id });
  if (!people?.length) return null;
  return (
    <section className="memory-others" aria-label="Shared with you">
      <h2>Shared with you</h2>
      <ul>
        {people.map((p) => (
          <li key={p.memberId}>
            <Link to={`/w/${w.workspace._id}/about/${p.memberId}`}>{p.name}</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
