import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/** Identifiers and counts share the same quiet, unboxed type. */
export function Fact({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="fact"
      data-fact=""
      className={cn('font-mono text-2xs font-normal text-subtle-foreground tabular-nums', className)}
      {...props}
    />
  );
}
