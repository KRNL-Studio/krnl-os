import * as React from 'react';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/**
 * A box of related things on a page: the card ground, a 1px hairline, no shadow, radius 8.
 * `list` is a card of rows split by hairlines (members, devices, inbox items); render it as a `ul`
 * with `render={<ul />}`. `padded` is a card of content with its own padding. Anything else it holds
 * is laid out by the page.
 */
const cardVariants = cva('rounded-lg bg-card text-card-foreground ring-1 ring-border', {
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

export { Card };
