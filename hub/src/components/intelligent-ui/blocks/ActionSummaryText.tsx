import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { ActionSummary } from '../actionText';

/** Values longer than this start folded, with a control that shows the rest. Nothing is ever cut off. */
export const FOLD_AT = 240;

function FullValue({ value }: { value: string }) {
  const [open, setOpen] = useState(false);
  const long = value.length > FOLD_AT;
  return (
    <span className="flex min-w-0 flex-col items-start gap-1">
      <span data-action-value className="font-mono break-all whitespace-pre-wrap text-foreground">
        {long && !open ? `${value.slice(0, FOLD_AT)}…` : value}
      </span>
      {long && (
        <Button type="button" variant="link" size="xs" aria-expanded={open} className="h-auto px-0" onClick={() => setOpen((o) => !o)}>
          {open ? 'Show less' : `Show all ${value.length} characters`}
        </Button>
      )}
    </span>
  );
}

/** The body of an action's confirmation: the link, the row, and every field and value it will write. */
export function ActionSummaryText({ summary, note }: { summary: ActionSummary; note?: string }) {
  return (
    <span className="flex flex-col gap-2">
      {note && <span>{note}</span>}
      {summary.target && <span className="font-mono text-xs break-all text-foreground">{summary.target}</span>}
      {summary.row && (
        <span data-action-row className="flex min-w-0 flex-col gap-0.5 text-xs">
          <span className="text-muted-foreground">Row</span>
          <span className="break-words text-foreground">{summary.row.title ?? 'Untitled'}</span>
          <span className="font-mono text-2xs break-all text-muted-foreground">{summary.row.id}</span>
        </span>
      )}
      {summary.lines.length > 0 && (
        <span className="flex flex-col gap-2 rounded-md border bg-raised p-2">
          {summary.lines.map((l) => (
            <span key={l.propertyId} className="flex min-w-0 flex-col gap-0.5 text-xs">
              <span className="text-muted-foreground">{l.name}</span>
              <FullValue value={l.value} />
            </span>
          ))}
        </span>
      )}
    </span>
  );
}
