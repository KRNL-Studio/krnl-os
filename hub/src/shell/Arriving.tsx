import { Suspense, useLayoutEffect, useReducer, useRef, type ReactNode } from 'react';
import { Input } from '@/components/ui/input';

type Early = { value: string; onChange: (value: string) => void };

/** Around a window whose code may still be on its way. Until it is there a field stands in for the window's own: what is typed is kept
 *  for it, and starts nothing on the page. Without a label no window is asked for. */
export function Arriving({ label, children, ...early }: Early & { label: string | null; children: ReactNode }) {
  // The window draws itself after the next paint, and a letter typed before that would go to the page. An update in the step that
  // takes the field away makes React finish both at once.
  const [, finish] = useReducer((n: number) => n + 1, 0);
  return <Suspense fallback={label && <Field label={label} {...early} onLeave={finish} />}>{children}</Suspense>;
}

function Field({ label, value, onChange, onLeave }: Early & { label: string; onLeave: () => void }) {
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const from = document.activeElement;
    field.current?.focus({ preventScroll: true });
    return () => {
      if (from instanceof HTMLElement) from.focus({ preventScroll: true });
      onLeave();
    };
  }, [onLeave]);
  return <Input ref={field} aria-label={label} className="sr-only" value={value} onChange={(e) => onChange(e.target.value)} />;
}
