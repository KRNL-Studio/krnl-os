import { useState } from 'react';
import { useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ListSkeleton } from '@/components/ui/skeleton';
import { Markdown } from '@/chat/Markdown';

/** The descriptions an issue had before, newest first. An editor can take one back into the editor. */
export function DescriptionHistory({
  issueId,
  open,
  onOpenChange,
  onUse,
}: {
  issueId: Id<'issues'>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUse?: (text: string) => void;
}) {
  const history = useQuery(api.issues.descriptionHistory, open ? { issueId } : 'skip');
  const [shown, setShown] = useState<number | null>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" className="max-h-[85dvh] overflow-auto">
        <DialogHeader>
          <DialogTitle>Earlier descriptions</DialogTitle>
          <DialogDescription className="sr-only">
            Each edit keeps the description it replaced. The latest 50 are kept.
          </DialogDescription>
        </DialogHeader>
        {history === undefined ? (
          <ListSkeleton rows={3} density="compact" />
        ) : !history.length ? (
          <p className="text-sm text-subtle-foreground">No earlier versions</p>
        ) : (
          <ol className="-mx-2 flex flex-col">
            {history.map((h) => (
              <li key={h.revision} className="flex flex-col gap-2 rounded-md px-2 py-1.5">
                <div className="flex min-h-8 flex-wrap items-center gap-1">
                  <p className="min-w-0 flex-1 text-sm">
                    {h.author?.name ?? 'Someone'}
                    <span className="text-subtle-foreground">
                      {' '}
                      · {formatDistanceToNowStrict(h.savedAt, { addSuffix: true })}
                    </span>
                  </p>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-expanded={shown === h.revision}
                    onClick={() => setShown(shown === h.revision ? null : h.revision)}
                  >
                    {shown === h.revision ? 'Hide' : 'Show'}
                  </Button>
                  {onUse && (
                    <Button size="xs" variant="secondary" onClick={() => onUse(h.description)}>
                      Edit from this
                    </Button>
                  )}
                </div>
                {shown === h.revision && <Markdown body={h.description} className="text-sm" />}
              </li>
            ))}
          </ol>
        )}
      </DialogContent>
    </Dialog>
  );
}
