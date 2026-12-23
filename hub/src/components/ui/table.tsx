import * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * Rows of facts with columns: imports, exports, runs, usage. 12 px text-3 headings over a stronger rule, 36 px rows split by
 * hairlines, numbers in tabular figures. It scrolls sideways inside its own box, never the page.
 */
function Table({ className, ...props }: React.ComponentProps<'table'>) {
  return (
    <div data-slot="table-container" className="relative w-full overflow-x-auto overscroll-x-contain">
      <table data-slot="table" className={cn('w-full text-sm tabular-nums', className)} {...props} />
    </div>
  );
}

function TableHeader({ className, ...props }: React.ComponentProps<'thead'>) {
  return <thead data-slot="table-header" className={cn('[&_tr]:border-b [&_tr]:border-border-strong', className)} {...props} />;
}

function TableBody({ className, ...props }: React.ComponentProps<'tbody'>) {
  return <tbody data-slot="table-body" className={cn('[&_tr:last-child]:border-0', className)} {...props} />;
}

function TableRow({ className, ...props }: React.ComponentProps<'tr'>) {
  return (
    <tr
      data-slot="table-row"
      className={cn('border-b transition-colors hover:bg-fill-hover hover:duration-0 data-[state=selected]:bg-fill-selected', className)}
      {...props}
    />
  );
}

function TableHead({ className, ...props }: React.ComponentProps<'th'>) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        'h-(--space-control) px-(--space-medium) text-left align-middle text-xs font-medium whitespace-nowrap text-subtle-foreground first:pl-(--space-large) last:pr-(--space-large) [&:has([role=checkbox])]:pr-0',
        className,
      )}
      {...props}
    />
  );
}

function TableCell({ className, ...props }: React.ComponentProps<'td'>) {
  return (
    <td
      data-slot="table-cell"
      className={cn('h-(--space-row) px-(--space-medium) align-middle first:pl-(--space-large) last:pr-(--space-large) [&:has([role=checkbox])]:pr-0', className)}
      {...props}
    />
  );
}

export { Table, TableBody, TableCell, TableHead, TableHeader, TableRow };
