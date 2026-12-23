import type { ReactElement } from 'react';
import { toast } from 'sonner';
import { Hint } from '@/components/Hint';
import { useCanHover } from '@/lib/hover';

/**
 * The control stays focusable, and a hint says why it cannot be used. On a touch screen a lasting reason sits below it.
 * A passing one (no connection) is told on a tap: a line under every button would move the page each time it drops.
 */
export function Unavailable({ why, passing, children }: { why: string; passing?: boolean; children: ReactElement }) {
  const hover = useCanHover();
  if (hover) return <Hint label={why}>{children}</Hint>;
  if (passing)
    return (
      <span className="contents" role="presentation" onClick={() => toast.error(why, { id: 'unavailable' })}>
        {children}
      </span>
    );
  return (
    <span className="inline-flex flex-col items-center gap-1">
      {children}
      <span aria-hidden className="text-xs text-subtle-foreground">
        {why}
      </span>
    </span>
  );
}
