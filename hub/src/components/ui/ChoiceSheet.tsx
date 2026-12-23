import type { ReactNode } from 'react';
import './choice-sheet.css';

/** The list and the selected item share one sheet. On a phone the list goes first. */
export function ChoiceSheet({
  title,
  choices,
  children,
  compact,
}: {
  title: string;
  choices: ReactNode;
  children: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className="choice-sheet" data-compact={compact || undefined}>
      <div className="choice-index">
        <h1>{title}</h1>
        {choices}
      </div>
      <div className="choice-body @container">{children}</div>
    </div>
  );
}
