import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Dock the tools outside the text flow. Focusing a block must not move it under the pointer. */
export function DocumentToolRow({ shown, children, onDone }: { shown: boolean; children: ReactNode; onDone?: () => void }) {
  return (
    <div
      className={cn('doc-tools', !shown && 'invisible')}
      role="toolbar"
      aria-label="Document tools"
      aria-hidden={shown ? undefined : true}
      inert={!shown}
    >
      <div className="doc-tools-scroll">{children}</div>
      {onDone && <Button variant="ghost" className="touch-face" onClick={onDone}>Done</Button>}
    </div>
  );
}
