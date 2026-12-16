import { useState } from 'react';
import { Plus, Tag, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Hint } from '@/components/Hint';
import { composing } from '@/lib/keys';
import { cn } from '@/lib/utils';
import { chipTrigger, trigger } from './pickers';
import { LABEL_MAX, LABELS_MAX } from './meta';
import { withLabel } from './edit';

/**
 * Labels as one control that opens a field to type a label into (Enter adds it) above the ones already picked, each
 * with its own button to take it off. In New issue (`look="chip"`) it is one chip like the other properties, showing
 * two names then a count, so adding one never adds a chip and reflows the row. On an issue's page (`look="add"`) the
 * labels are already shown beside it, so it is a small "Add label" that stays its size at any width.
 */
export function LabelsChip({
  labels,
  label,
  onLabel,
  onLabels,
  look = 'chip',
}: {
  labels: string[];
  /** A label typed and not yet added. New issue keeps it with the draft and sends it with the issue. */
  label: string;
  onLabel: (label: string) => void;
  onLabels: (labels: string[]) => void;
  look?: 'chip' | 'add';
}) {
  const [open, setOpen] = useState(false);
  const add = () => {
    const next = withLabel(labels, label);
    if (next) onLabels(next);
    onLabel('');
  };
  // Two names at most, then a count, as a filter chip shows them, so the chip stays near one width.
  const shown = labels.length > 2 ? `${labels.slice(0, 2).join(', ')} +${labels.length - 2}` : labels.join(', ');
  return (
    <Popover open={open} onOpenChange={setOpen}>
      {look === 'add' ? (
        <PopoverTrigger
          // A property value's trigger, as Status and Priority beside it (spec 7), in the grey of an empty value. Its
          // name is the words it shows, so "Add label" said aloud finds it; the labels are listed beside it.
          className={cn(trigger, 'text-subtle-foreground [&_svg]:size-3.5')}
        >
          <Plus aria-hidden />
          Add label
        </PopoverTrigger>
      ) : (
        <PopoverTrigger
          className={cn(chipTrigger, 'max-w-40')}
          aria-label={labels.length ? `Labels: ${labels.join(', ')}. Change labels` : 'Labels: none. Add a label'}
        >
          <Tag aria-hidden className="size-3.5 text-faint-foreground" />
          <span className={cn('truncate', !shown && 'text-muted-foreground')}>{shown || 'Labels'}</span>
        </PopoverTrigger>
      )}
      <PopoverContent
        align="start"
        className="w-60 gap-1 p-1"
        onKeyDown={(e) => {
          // Escape closes this, not the dialog under it.
          if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
          }
        }}
      >
        {labels.length >= LABELS_MAX ? (
          <p className="flex h-7 items-center px-2 text-xs text-subtle-foreground">{LABELS_MAX} labels at most</p>
        ) : (
          <Input
            autoFocus
            value={label}
            onChange={(e) => onLabel(e.target.value)}
            onKeyDown={(e) => {
              // Enter adds the label and does not create the issue. ⌘↵ still creates it, with this label.
              if (e.key !== 'Enter' || e.metaKey || e.ctrlKey || composing(e)) return;
              e.preventDefault();
              add();
            }}
            maxLength={LABEL_MAX}
            placeholder="Add a label"
            aria-label={`Add label, up to ${LABEL_MAX} characters`}
          />
        )}
        {labels.map((l) => (
          <div key={l} className="flex h-7 items-center gap-2 rounded-md pr-0.5 pl-2 text-sm">
            <span className="min-w-0 flex-1 truncate">{l}</span>
            <Hint label={`Remove label ${l}`}>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove label ${l}`}
                onClick={() => onLabels(labels.filter((x) => x !== l))}
              >
                <X />
              </Button>
            </Hint>
          </div>
        ))}
      </PopoverContent>
    </Popover>
  );
}
