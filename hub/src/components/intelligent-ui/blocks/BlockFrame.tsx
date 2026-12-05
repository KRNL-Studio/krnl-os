import type { ReactNode } from 'react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/**
 * The box every data block sits in: a hairline card with a title row and, on the right, its source. In a narrow
 * column the source gives way first, so the title stays readable. A `flush` block (a table) runs its content to
 * the card's edges, and its title row keeps the inset.
 */
export function BlockFrame({
  title,
  meta,
  children,
  className,
  blockId,
  kind,
  flush = false,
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
      className={cn('flex min-w-0 flex-col gap-3 p-4', flush && 'px-0 pb-1', className)}
    >
      {(title || meta) && (
        <div className={cn('flex min-w-0 items-baseline justify-between gap-3', flush && 'px-4')}>
          {title && <h3 className="max-w-full shrink-0 truncate text-sm font-medium text-foreground">{title}</h3>}
          {meta && <div className="min-w-0 truncate font-mono text-2xs text-muted-foreground">{meta}</div>}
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
