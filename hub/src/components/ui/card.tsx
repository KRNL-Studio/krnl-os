import * as React from 'react';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * A box of related things on a page: white (lifted in dark) with a hairline, no shadow.
 * `list` is a card of rows split by hairlines (members, devices, inbox items); render it as a `ul`
 * with `render={<ul />}`. `padded` is a card of content with its own padding.
 */
const cardVariants = cva('rounded-xl bg-card text-card-foreground shadow-raised', {
  variants: {
    variant: {
      plain: '',
      padded: 'p-4',
      list: 'divide-y divide-border overflow-hidden',
    },
  },
  defaultVariants: { variant: 'plain' },
});

function Card({
  className,
  variant,
  render,
  ...props
}: useRender.ComponentProps<'div'> & React.ComponentProps<'div'> & VariantProps<typeof cardVariants>) {
  return useRender({
    defaultTagName: 'div',
    props: mergeProps<'div'>({ className: cn(cardVariants({ variant }), className) }, props),
    render,
    state: { slot: 'card' },
  });
}

function CardHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-header"
      className={cn('flex min-h-11 items-center gap-2 border-b px-4 py-2.5', className)}
      {...props}
    />
  );
}

/** The card's heading: 13 semibold, like a section title inside the panel. */
function CardTitle({ className, ...props }: React.ComponentProps<'h3'>) {
  return <h3 data-slot="card-title" className={cn('min-w-0 flex-1 truncate text-sm font-semibold', className)} {...props} />;
}

function CardDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return <p data-slot="card-description" className={cn('text-xs text-muted-foreground', className)} {...props} />;
}

/** Buttons or a count at the right of the header. */
function CardAction({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-action" className={cn('ml-auto flex shrink-0 items-center gap-1.5', className)} {...props} />;
}

function CardContent({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="card-content" className={cn('p-4', className)} {...props} />;
}

function CardFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="card-footer"
      className={cn('flex items-center gap-2 border-t bg-raised px-4 py-2.5', className)}
      {...props}
    />
  );
}

export { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle, cardVariants };
