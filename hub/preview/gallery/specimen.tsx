import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** One labelled state of a primitive: the label on the left in text-3, the thing on the right. */
export function Specimen({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className="grid grid-cols-[120px_minmax(0,1fr)] items-center gap-4 py-2 max-md:grid-cols-1 max-md:gap-2">
      <span className="text-xs text-subtle-foreground">{label}</span>
      <div className={cn('flex min-w-0 flex-wrap items-center gap-2', className)}>{children}</div>
    </div>
  );
}
