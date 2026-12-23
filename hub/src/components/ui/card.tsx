import * as React from 'react';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * A box of related things on a page: the card ground, a 1px hairline, no shadow, radius 8.
 * `list` is a card of rows (attachments, revisions, form fields); render it as a `ul` with
 * `render={<ul />}`. Its rows have no hairlines between them: their padding and hover fill part them
 * (spec 3.1, checklist 23). `padded` is a card of content with its own padding. Anything else it
 * holds is laid out by the page.
 */
const cardVariants = cva('rounded-lg bg-card text-card-foreground ring-1 ring-border', {
  variants: {
    variant: {
      plain: '',
      padded: 'p-4',
      list: 'overflow-hidden py-1',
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

export { Card };
