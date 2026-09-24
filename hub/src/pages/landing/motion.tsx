import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

export const prefersReducedMotion = () =>
  typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** True once the element has scrolled into view, and stays true. */
export function useInView<T extends Element>(margin = '0px 0px -12% 0px') {
  const ref = useRef<T>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return;
    if (prefersReducedMotion() || !('IntersectionObserver' in window)) {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          io.disconnect();
        }
      },
      { rootMargin: margin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [margin, seen]);
  return [ref, seen] as const;
}

/** Fades and lifts its children in the first time they scroll into view. */
export function Reveal({
  children,
  className,
  delay = 0,
  as: Tag = 'div',
}: {
  children: React.ReactNode;
  className?: string;
  delay?: number;
  as?: 'div' | 'li' | 'section';
}) {
  const [ref, seen] = useInView<HTMLDivElement>();
  return (
    <Tag
      ref={ref as React.Ref<never>}
      data-shown={seen || undefined}
      className={cn('reveal', className)}
      style={{ transitionDelay: `${delay}ms` }}
    >
      {children}
    </Tag>
  );
}

/** Steps 0..count-1 on a timer while visible, then holds on the last step for
 *  a moment and starts again. Reduced motion shows the last step only. */
export function useSequence(count: number, stepMs: number, holdMs: number, active: boolean) {
  const [step, setStep] = useState(() => (prefersReducedMotion() ? count - 1 : 0));
  useEffect(() => {
    if (!active || prefersReducedMotion()) return;
    const t = setTimeout(() => setStep((s) => (s >= count - 1 ? 0 : s + 1)), step >= count - 1 ? holdMs : stepMs);
    return () => clearTimeout(t);
  }, [step, count, stepMs, holdMs, active]);
  return step;
}
