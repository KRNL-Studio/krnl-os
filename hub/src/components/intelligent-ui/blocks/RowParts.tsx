import { ArrowUpRight } from 'lucide-react';
import { Link } from 'react-router';
import { Hint } from '@/components/Hint';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import type { UiTag } from '../resolve';
import { toneFor } from './optionTone';

/**
 * The name of a row, as the button that opens it. `covers` stretches the button over the nearest positioned box, so
 * a whole card or line opens the row. Where the host opens no rows it is plain text.
 */
export function RowName({
  databaseId,
  rowId,
  covers,
  className,
  children,
}: {
  databaseId: string;
  rowId: string;
  covers?: boolean;
  className?: string;
  children: string;
}) {
  const { onOpenRow } = useIntelligentUi();
  if (!onOpenRow) return <span className={cn('min-w-0 truncate', className)}>{children}</span>;
  return (
    <Button
      variant="link"
      size="xs"
      onClick={(e) => {
        // The line around it may open the row too.
        e.stopPropagation();
        onOpenRow(databaseId, rowId);
      }}
      // The whole box takes the touch, so the name is as tall as its text. Every button has a control's height, unlayered.
      style={covers ? { minHeight: 0 } : undefined}
      className={cn(
        'h-auto max-w-full min-w-0 justify-start rounded-xs border-0 p-0 text-left',
        covers && "after:absolute after:inset-0 after:content-['']",
        className,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
    </Button>
  );
}

/** A cell's options, in their own colours. `onCard` is for those drawn on the block's card, which has the colour of the progress tone. */
export function Tags({ tags, onCard }: { tags: UiTag[]; onCard?: boolean }) {
  return (
    <span className="inline-flex max-w-full flex-wrap gap-1">
      {tags.map((t) => {
        const tone = toneFor(t.color);
        return (
          <Badge key={t.text} tone={tone} className={cn(onCard && tone === 'progress' && 'bg-raised')}>
            {t.text}
          </Badge>
        );
      })}
    </span>
  );
}

/** A block's note beside its title, with the way to the database it reads, to sort, filter and edit all of it. */
export function DatabaseMeta({ databaseId, name, children }: { databaseId: string; name: string; children: string }) {
  const { databaseHref } = useIntelligentUi();
  if (!databaseHref) return children;
  return (
    <span className="flex items-center gap-1.5">
      <span className="truncate">{children}</span>
      <Hint label={`Open ${name}`}>
        <Link
          to={databaseHref(databaseId)}
          aria-label={`Open ${name}`}
          className="-my-1 grid size-6 shrink-0 place-items-center rounded-xs text-muted-foreground hover:bg-fill-hover hover:text-foreground"
        >
          <ArrowUpRight className="size-4" aria-hidden />
        </Link>
      </Hint>
    </span>
  );
}
