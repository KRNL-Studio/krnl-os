import { useEffect, useState } from 'react';
import { Bot, CircleDot, FileText, Hash, Waypoints } from 'lucide-react';
import { cn } from '@/lib/utils';
import { prefersReducedMotion, useInView } from './motion';

/* A room code on a split-flap board, and what that code lets someone do. */

const CODE = 'QX7T-M2KD';
// Room codes skip 0, O, 1, I and L so they survive being read aloud.
const ABC = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

export function Flaps() {
  const [ref, seen] = useInView<HTMLDivElement>('0px 0px -15% 0px');
  const [tick, setTick] = useState(() => (prefersReducedMotion() ? 99 : 0));
  useEffect(() => {
    if (!seen || tick >= 40) return;
    const t = setTimeout(() => setTick((n) => n + 1), 70);
    return () => clearTimeout(t);
  }, [seen, tick]);

  return (
    <div ref={ref} className="flex justify-center gap-1 sm:gap-2" role="img" aria-label={`Room code ${CODE}`}>
      {CODE.split('').map((ch, i) => {
        if (ch === '-') return <span key={i} className="w-2 self-center text-center font-mono text-2xl text-[var(--ink-40)] sm:w-5 sm:text-4xl">-</span>;
        const lands = 8 + i * 3;
        const done = tick >= lands;
        const shown = done ? ch : seen ? ABC[(tick * 7 + i * 13) % ABC.length] : ' ';
        return (
          <span key={i} data-flip={!done && seen && tick > 0 ? tick : undefined} className="flap h-14 w-9 text-[28px] sm:h-24 sm:w-16 sm:text-[52px]">
            {shown}
          </span>
        );
      })}
    </div>
  );
}

const PERMS = [
  { icon: Hash, label: 'Chat', level: 3, color: 'var(--sky)' },
  { icon: CircleDot, label: 'Issues', level: 2, color: 'var(--rose)' },
  { icon: FileText, label: 'Docs', level: 1, color: 'var(--mint)' },
  { icon: Waypoints, label: 'Boards', level: 1, color: 'var(--sun)' },
  { icon: Bot, label: 'Agents', level: 0, color: 'var(--lilac)' },
];
const LEVELS = ['None', 'View', 'Comment', 'Edit'];

export function CodeCard() {
  return (
    <div className="l-soft mx-auto w-full max-w-md p-2 text-left" aria-label="What this code unlocks">
      <div className="flex items-center justify-between px-3 pt-2 pb-3 text-[13px]">
        <span className="font-semibold">This code unlocks</span>
        <span className="text-[var(--ink-40)]">Vale project</span>
      </div>
      <ul className="divide-y divide-[var(--ink-06)] rounded-xl bg-[var(--paper)] px-3">
        {PERMS.map((p) => (
          <li key={p.label} className="flex h-11 items-center gap-2.5 text-[13.5px]">
            <p.icon className="size-4" style={{ color: p.color }} aria-hidden />
            <span className="font-medium">{p.label}</span>
            <span className="ml-auto flex rounded-lg bg-white p-0.5 text-[11.5px] shadow-[0_0_0_1px_var(--ink-06)]">
              {LEVELS.slice(1).map((l, i) => (
                <span key={l} className={cn('rounded-md px-1.5 py-0.5 sm:px-2', i + 1 === p.level ? 'bg-[var(--ink)] font-medium text-white' : 'text-[var(--ink-40)]')}>
                  {l}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-x-4 gap-y-1 px-3 pt-3 pb-2 text-[12.5px] text-[var(--ink-60)]">
        <span>Works 5 times</span>
        <span>Expires in 7 days</span>
        <span>Revoke it any time</span>
      </div>
    </div>
  );
}
