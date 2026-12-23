import { useMutation, usePaginatedQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { confirmAction } from '@/lib/confirm';
import { toastError } from '@/lib/errors';
import { plural } from '@/lib/selection';
import { useMinute } from '@/lib/useMinute';
import { changeSaid } from './words';

/** Every change to the page, who made it, and the way back. */
export function AboutHistory({ onClose }: { onClose: () => void }) {
  const { results, status, loadMore } = usePaginatedQuery(api.aboutMe.history, {}, { initialNumItems: 30 });
  const undo = useMutation(api.aboutMe.undo);
  const clear = useMutation(api.aboutMe.clearHistory);
  const now = useMinute();
  const forget = async () => {
    const yes = await confirmAction({
      title: 'Clear what changed?',
      description: 'The page stays as it is. Every earlier version of its lines goes for good, and none of the changes can be undone.',
      confirmLabel: 'Clear',
      destructive: true,
    });
    if (!yes) return;
    try {
      toast.success(`${plural(await clear({}), 'change')} cleared`);
    } catch (e) {
      toastError(e);
    }
  };
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="memory-side">
        <SheetHeader>
          <SheetTitle>What changed</SheetTitle>
          <SheetDescription>Only you can see this. Your AIs and teammates see the page as it is now.</SheetDescription>
        </SheetHeader>
        {status !== 'LoadingFirstPage' && !results.length ? (
          <Empty texture={false} line="No changes yet" />
        ) : (
          <ol className="memory-past">
            {results.map((change) => (
              <li key={change.id}>
                <p className="fact-said">{changeSaid(change, now)}</p>
                {change.before !== undefined && change.before !== change.after && <del>{change.before}</del>}
                {change.after !== undefined && <p>{change.after}</p>}
                {change.canUndo && (
                  <Button variant="secondary" className="fact-true" onClick={() => void undo({ id: change.id }).catch(toastError)}>
                    Undo
                  </Button>
                )}
              </li>
            ))}
          </ol>
        )}
        {results.length > 0 && (
          <div className="memory-side-end">
            {status === 'CanLoadMore' && (
              <Button variant="secondary" onClick={() => loadMore(50)}>
                Show older
              </Button>
            )}
            <Button variant="ghost" onClick={() => void forget()}>
              Clear history
            </Button>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
