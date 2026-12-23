import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { markColour as mapped, markFill } from '@/shell/projectColour';

export type Crumb = {
  label: ReactNode;
  /** Where the crumb goes. The last crumb is the current page and is not a link. */
  to?: string;
  /** The spec's name for `to` (docs/design/kernel-ui-spec.md 3.3). Either works. */
  href?: string;
  /** A project crumb's stored colour: it carries the project's 8 px mark, drawn through markColour. */
  markColour?: string;
};

/** The 8 px project mark: a circle in the project's colour, softened so it never shouts and still reads (spec 2.5). */
export function CrumbMark({ colour, className }: { colour: string; className?: string }) {
  const shown = mapped(colour);
  return (
    <span
      aria-hidden
      data-slot="project-mark"
      data-colour={shown}
      className={cn('size-2 shrink-0 rounded-full', className)}
      style={{ background: markFill(shown) }}
    />
  );
}
