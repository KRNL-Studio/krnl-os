import type { ReactNode } from 'react';
import { rove } from './roving';

type Choice<T extends string> = { value: T; label: ReactNode };

/** One of a few: a radio group that looks like a segmented control. */
export function Choices<T extends string>({
  label,
  choices,
  value,
  onPick,
  className = 'seg',
}: {
  label: string;
  choices: readonly Choice<T>[];
  value: T;
  onPick: (value: T) => void;
  className?: string;
}) {
  const at = choices.findIndex((c) => c.value === value);
  return (
    <div className={className} role="radiogroup" aria-label={label}>
      {choices.map((c, i) => (
        <button
          key={c.value}
          type="button"
          role="radio"
          aria-checked={i === at}
          tabIndex={i === at ? 0 : -1}
          data-value={c.value}
          onClick={() => onPick(c.value)}
          onKeyDown={(e) => rove(e, at, choices.length, (n) => onPick(choices[n].value))}
        >
          {c.label}
        </button>
      ))}
    </div>
  );
}
