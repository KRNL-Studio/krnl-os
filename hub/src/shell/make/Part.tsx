import type { ReactNode } from 'react';
import { SegmentedControl, type SegmentedControlProps } from '@/components/ui/segmented';
import { Slider } from '@/components/ui/slider';

/** A choice in the panel, under its name. */
export function Part<V extends string>({ title, children, ...choice }: { title: string; children?: ReactNode } & SegmentedControlProps<V>) {
  return (
    <section>
      <h3 aria-hidden>{title}</h3>
      <SegmentedControl aria-label={title} block {...choice} />
      {children}
    </section>
  );
}

export function Amount({ title, says, ...slider }: { title: string; says: string; value: number; min: number; max: number; onValueChange: (value: number) => void }) {
  return (
    <section>
      <h3 aria-hidden>{title}</h3>
      <Slider aria-label={title} says={says} {...slider} />
    </section>
  );
}
