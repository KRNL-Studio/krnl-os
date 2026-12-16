import type { ReactNode } from 'react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/**
 * The box every data block sits in: a hairline card with a title row and, on the right, its source or count. A
 * padded card (spec 2.7): 16 px in on every side. `flush` lets the body run to the card's edges, as a table's rows
 * do; the title row keeps its 16 px, so it lines up with the table's first column (`TableCell` starts it 16 px in).
 * The meta is metadata, 12 text-3 (spec 2.8). Mono is for machine facts only, so a block whose meta is one (a total,
 * a widget's version) sets it in mono itself; a database's name or a row count is not one.
 */
export function BlockFrame({
  title,
  meta,
  children,
  className,
  blockId,
  kind,
  flush,
}: {
  title?: string;
  meta?: ReactNode;
  children: ReactNode;
  className?: string;
  blockId: string;
  kind: string;
  flush?: boolean;
}) {
  return (
    <Card
      data-ui-block={kind}
      data-block-id={blockId}
      className={cn('flex min-w-0 flex-col gap-3', flush ? 'pt-4 pb-1' : 'p-4', className)}
    >
      {(title || meta) && (
        <div data-block-head className={cn('flex min-w-0 items-baseline justify-between gap-3', flush && 'px-4')}>
          {title && <h3 className="min-w-0 truncate text-sm font-medium text-foreground">{title}</h3>}
          {meta && <div className="shrink-0 text-xs text-subtle-foreground tabular-nums">{meta}</div>}
        </div>
      )}
      {children}
    </Card>
  );
}

/** A quiet line for a block with nothing to show yet. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="py-2 text-sm text-muted-foreground">{children}</p>;
}
