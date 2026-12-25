import { useState, type ReactNode } from 'react';
import { ArrowUpRight, Check, Plus } from 'lucide-react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { Hint } from '@/components/Hint';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { Avatar } from '@/shell/Avatar';
import { startsWith } from '../adds';
import { useFirstPlace, useIntelligentUi } from '../context';
import type { RowPress, UiField, UiTag } from '../resolve';
import type { UiCellValue, UiFilter } from '../schema';
import { ActionButton } from './ActionButton';
import { EmptyLine } from './BlockFrame';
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
  if (!onOpenRow) return <span className={cn('ui-name min-w-0 truncate', className)}>{children}</span>;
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
        'ui-name h-auto max-w-full min-w-0 justify-start rounded-xs border-0 p-0 text-left hover:no-underline',
        covers && "after:absolute after:inset-0 after:content-['']",
        className,
      )}
    >
      <span className="min-w-0 truncate">{children}</span>
    </Button>
  );
}

/** A cell's options, in their own colours. */
export function Tags({ tags }: { tags: UiTag[] }) {
  return (
    <span className="inline-flex max-w-full flex-wrap gap-1">
      {tags.map((t) => (
        <Badge key={t.text} tone={toneFor(t.color)}>
          {t.text}
        </Badge>
      ))}
    </span>
  );
}

/** Someone, as a face. */
export function Face({ name }: { name: string }) {
  return (
    <>
      <Avatar name={name} size="sm" />
      <span className="sr-only">{name}</span>
    </>
  );
}

/** A detail across from a row's name. */
export function End({ field }: { field: UiField }) {
  if (field.tags?.length) return <Tags tags={field.tags} />;
  if (field.kind === 'person')
    return (
      <Hint label={`${field.name}: ${field.text}`}>
        <span className="relative z-1 inline-flex">
          <Face name={field.text} />
        </span>
      </Hint>
    );
  if (field.kind === 'tick') return field.text === 'Yes' ? <Check className="size-4" role="img" aria-label={field.name} /> : null;
  return (
    <span className="ui-end" data-strong={field.kind === 'number' || undefined}>
      {/* A bare number says what it is of. Money does already. */}
      <span className={field.bare ? 'ui-of' : 'sr-only'}>{field.name}</span> {field.text}
    </span>
  );
}

/** What there is to do with a row, done with one press and undone with another. A row that says so already has a tick. */
export function Press({ blockId, databaseId, rowId, title, press }: { blockId: string; databaseId: string; rowId: string; title: string; press: RowPress }) {
  const { onExecuteAction } = useIntelligentUi();
  const [writing, setWriting] = useState(false);
  if (press.done) return <Check className="ui-press size-4 shrink-0 text-muted-foreground" role="img" aria-label={press.label} />;
  if (!onExecuteAction) return null;
  const write = async (values: RowPress['values'], then?: () => void) => {
    try {
      await onExecuteAction({ type: 'db_row_update', databaseId, rowId, values }, { source: 'block', blockId });
      then?.();
    } catch (e) {
      toast.error(errorText(e));
    }
  };
  const run = async () => {
    setWriting(true);
    await write(press.values, () => toast(`${press.label}: ${title}`, { action: { label: 'Undo', onClick: () => void write(press.before) } }));
    setWriting(false);
  };
  return (
    // It stands over the button that opens the row.
    <Button variant="secondary" size="sm" requiresServer className="ui-press relative z-1 shrink-0" aria-label={`${press.label}: ${title}`} disabled={writing} onClick={() => void run()}>
      {press.label}
    </Button>
  );
}

/** A block that shows rows of a table, as far as adding one to it goes. */
type Rows = { id: string; databaseId: string; filter?: UiFilter };

/** Adds a row that belongs among those the block shows, and opens it to fill in. Undefined where nobody can. */
function useAdd({ id, databaseId, filter }: Rows, values?: Record<string, UiCellValue>) {
  const { data, resolve, onExecuteAction, onOpenRow } = useIntelligentUi();
  const [adding, setAdding] = useState(false);
  const starts = startsWith(filter, data.getDatabase(databaseId)?.properties ?? [], resolve.today);
  if (!onExecuteAction || !onOpenRow || !starts) return undefined;
  const add = async () => {
    setAdding(true);
    try {
      await onExecuteAction({ type: 'db_row_create', databaseId, values: { ...values, ...starts } }, { source: 'block', blockId: id });
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setAdding(false);
    }
  };
  return { adding, add: () => void add() };
}

const ICON = 'grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-fill-hover hover:text-foreground';

/** What stands across from the title of a block that shows rows: its note, a new row, and the way to the table itself, to sort, filter and
 *  edit all of it. `values` is what a new row has besides what the block's filter asks of it. */
export function Source({ block, name, adds = true, values, children }: { block: Rows; name: string; adds?: boolean; values?: Record<string, UiCellValue>; children?: ReactNode }) {
  const { databaseHref } = useIntelligentUi();
  const add = useAdd(block, values);
  return (
    <>
      {children}
      {adds && add && (
        <Hint label={`Add to ${name}`}>
          <Button variant="ghost" size="icon-sm" requiresServer className={ICON} aria-label={`Add to ${name}`} disabled={add.adding} onClick={add.add}>
            <Plus className="size-4" aria-hidden />
          </Button>
        </Hint>
      )}
      {databaseHref && (
        <Hint label={`Open ${name}`}>
          <Link to={databaseHref(block.databaseId)} aria-label={`Open ${name}`} className={ICON}>
            <ArrowUpRight className="size-4" aria-hidden />
          </Link>
        </Hint>
      )}
    </>
  );
}

/** The button for the first row of a table that has none, in the block it is asked for in. */
export function FirstRow({ block, values }: { block: Rows; values?: Record<string, UiCellValue> }) {
  const { data } = useIntelligentUi();
  const place = useFirstPlace(block.databaseId);
  // A new row need not be one this block shows, when no block would.
  const [here, anywhere] = [useAdd(block, values), useAdd({ ...block, filter: undefined })];
  const add = here ?? anywhere;
  if (place?.blockId !== block.id || !add) return null;
  return (
    <div className="mt-3">
      {place.button ? (
        <ActionButton block={place.button} first />
      ) : (
        <Button variant="secondary" requiresServer disabled={add.adding} onClick={add.add}>
          {`Add to ${data.getDatabase(block.databaseId)?.name ?? 'it'}`}
        </Button>
      )}
    </div>
  );
}

/** What a block that shows rows says with none to show, and the way to the first. */
export function NoRows({ block, children }: { block: Rows; children: ReactNode }) {
  return (
    <>
      <EmptyLine>{children}</EmptyLine>
      <FirstRow block={block} />
    </>
  );
}
