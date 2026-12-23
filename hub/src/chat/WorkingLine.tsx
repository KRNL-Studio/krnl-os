import { useEffect, useState } from 'react';
import { CircleDot } from 'lucide-react';
import { WorkingIcon } from '@/components/WorkingIcon';
import { counted } from '@/lib/dates';
import { doing, type Run } from './useWorking';

/** A wait shorter than this is not counted out loud. */
const COUNT_FROM_MS = 5_000;
/** Since when it has been doing it. */
const since = ({ run }: Run) => (run.status === 'running' ? (run.startedAt ?? run._creationTime) : run._creationTime);

/** The one mark and the words of an AI at work. It counts by itself, so nothing around it draws again. */
export function Doing({ r }: { r: Run }) {
  const from = since(r);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const ms = now - from;
  const { said, why, turns } = doing(r, ms);
  return (
    <>
      {turns ? <WorkingIcon /> : <CircleDot aria-hidden />}
      <span>
        {said} {why ? <small>{why}</small> : ms >= COUNT_FROM_MS && <small aria-hidden>{counted(ms)}</small>}
      </span>
    </>
  );
}

/** The AIs at work, where the answer will come. */
export function WorkingLines({ runs }: { runs: readonly Run[] }) {
  // The one working comes before the ones that wait for it. A row stays the same row from asked to answered.
  const rows = [...runs].sort((a, b) => Number(b.run.status === 'running') - Number(a.run.status === 'running') || a.run._creationTime - b.run._creationTime);
  const nth = new Map<string, number>();
  return rows.map((r) => {
    const n = (nth.get(r.agent._id) ?? 0) + 1;
    nth.set(r.agent._id, n);
    return (
      <p key={`${r.agent._id}-${n}`} data-working className="feed-working">
        <Doing r={r} />
      </p>
    );
  });
}
