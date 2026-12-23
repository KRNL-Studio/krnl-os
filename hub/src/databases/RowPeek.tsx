import { lazy, Suspense } from 'react';
import type { Id } from '../../shared/api';
import { PageSkeleton } from '@/components/ui/skeleton';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import type { RowData } from './RowPage';

const RowContent = lazy(() => import('./RowPage').then((m) => ({ default: m.RowContent })));

/** A row in the panel at the side, over the table or the app page it was opened from. */
export function RowPeek({
  data,
  rowId,
  onOpenRow,
  onClose,
  fresh = false,
  onFinishTitle,
}: {
  /** The database the row is in. While it loads the panel shows the shape of a row. */
  data: RowData | undefined;
  rowId: Id<'databaseRows'> | null;
  onOpenRow: (rowId: Id<'databaseRows'>) => void;
  onClose: () => void;
  /** Just added: its title takes the focus, to be typed. */
  fresh?: boolean;
  onFinishTitle?: () => void;
}) {
  return (
    <Sheet open={!!rowId} onOpenChange={(open) => !open && onClose()}>
      <SheetContent showCloseButton={false} className="db-row-peek w-full! max-w-2xl! overflow-y-auto p-0">
        <SheetHeader className="sr-only">
          <SheetTitle>Row page</SheetTitle>
          <SheetDescription>Properties, notes and comments.</SheetDescription>
        </SheetHeader>
        {rowId &&
          (data ? (
            <Suspense fallback={<PageSkeleton kind="record" />}>
              <RowContent
                key={rowId}
                data={data}
                rowId={rowId}
                side
                onOpenRow={onOpenRow}
                focusTitle={fresh}
                onFinishTitle={fresh ? onFinishTitle : undefined}
              />
            </Suspense>
          ) : (
            <PageSkeleton kind="record" />
          ))}
      </SheetContent>
    </Sheet>
  );
}
