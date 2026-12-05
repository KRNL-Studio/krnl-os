import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * The tools above an editable doc. The row keeps its place while the editor is not focused, hidden and out of
 * reach, so focusing the editor never moves the doc: a press that started on a button inside a block (an App
 * Page's action, a database's controls) would otherwise end 36px above it, and the browser drops the click.
 */
export function DocumentToolRow({ shown, children }: { shown: boolean; children: ReactNode }) {
  return (
    <div
      className={cn('mb-2 flex items-center gap-1 px-3 sm:px-[54px]', !shown && 'invisible')}
      role="toolbar"
      aria-label="Document tools"
      aria-hidden={shown ? undefined : true}
      inert={!shown}
    >
      {children}
    </div>
  );
}
