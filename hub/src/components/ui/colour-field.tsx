import { useEffect, useRef, type ReactNode } from 'react';
import './colour-field.css';

/**
 * A colour, as a swatch with its name. It opens the device's own picker, which also takes a colour from anywhere on the screen. It
 * answers at every step of that, and `onDone` says when the picker is closed. `row` puts the name beside it, for a list of them.
 */
export function ColourField({
  label,
  value,
  onValueChange,
  onDone,
  row,
  children,
}: {
  label: string;
  /** Six digits after a hash. */
  value: string;
  onValueChange: (value: string) => void;
  onDone?: () => void;
  row?: boolean;
  /** Under the name, or beside it in a row. */
  children?: ReactNode;
}) {
  const field = useRef<HTMLInputElement>(null);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  // React's onChange is the browser's input event. Its own change event comes once, at the end.
  useEffect(() => {
    const el = field.current;
    const end = () => done.current?.();
    el?.addEventListener('change', end);
    return () => el?.removeEventListener('change', end);
  }, []);
  return (
    <label data-slot="colour-field" data-row={row || undefined}>
      <input ref={field} type="color" value={value} onChange={(e) => onValueChange(e.target.value)} />
      <span>{label}</span>
      {children}
    </label>
  );
}
