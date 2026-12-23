import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** A block's card. In a grid it is as tall as its neighbours, so a row of cards ends on one line. */
export function BlockFrame({
  title,
  wrapTitle,
  meta,
  children,
  className,
  blockId,
  kind,
  flush,
}: {
  title?: string;
  /** Lets the title take a second line instead of cutting it. */
  wrapTitle?: boolean;
  meta?: ReactNode;
  children: ReactNode;
  className?: string;
  blockId: string;
  kind: string;
  flush?: boolean;
}) {
  return (
    <section
      data-ui-block={kind}
      data-block-id={blockId}
      className={cn('flex h-full min-w-0 flex-col gap-4 rounded-xl bg-muted', flush ? 'pt-4 pb-1' : 'p-4', className)}
    >
      {(title || meta) && (
        <div data-block-head className={cn('flex min-w-0 items-baseline justify-between gap-3', flush && 'px-4')}>
          {title && (
            <h3
              className={cn(
                'min-w-0 text-md font-semibold tracking-display text-foreground',
                wrapTitle ? 'line-clamp-2' : 'truncate',
              )}
            >
              {title}
            </h3>
          )}
          {meta && <div className="max-w-1/2 truncate text-sm text-muted-foreground tabular-nums">{meta}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** A quiet line for a block with nothing to show yet. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="py-2 text-sm text-muted-foreground">{children}</p>;
}
