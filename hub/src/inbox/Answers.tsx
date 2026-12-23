import { useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { modalOpen, pageKey } from '@/lib/keys';

export type Answer = { label: string; run: () => void };

/** How long a sheet that came by itself lies there before it can be answered: as long as the one before it takes to leave. */
const LANDING = 350;

/**
 * The big answers to a question, the first in the accent. 1, 2 and 3 press them. A question that took another's place waits
 * a moment first, so a second press meant for the last one never answers this one.
 */
export function Answers({ list, hold }: { list: Answer[]; hold: boolean }) {
  const ready = useRef(!hold);
  const latest = useRef(list);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    latest.current = list;
  });
  useEffect(() => {
    if (ready.current) return;
    const t = setTimeout(() => (ready.current = true), LANDING);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const answer = latest.current[Number(e.key) - 1];
      // A sheet that has been answered is still here while it leaves.
      if (!answer || e.shiftKey || !pageKey(e) || modalOpen() || box.current?.closest('[inert]')) return;
      e.preventDefault();
      if (ready.current && !e.repeat) answer.run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div ref={box} className="inbox-answers" role="group" aria-label="Your answer">
      {list.map(({ label, run }, i) => (
        <Button
          key={label}
          requiresServer
          variant={i ? 'secondary' : 'attention'}
          aria-keyshortcuts={String(i + 1)}
          onClick={() => ready.current && run()}
        >
          {label}
          <Kbd aria-hidden>{i + 1}</Kbd>
        </Button>
      ))}
    </div>
  );
}
