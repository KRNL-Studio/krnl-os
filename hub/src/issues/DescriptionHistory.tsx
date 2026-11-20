import { useState } from 'react';
import { useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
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
      <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Earlier descriptions</DialogTitle>
          <DialogDescription>Each edit keeps the description it replaced. The latest 50 are kept.</DialogDescription>
        </DialogHeader>
        {history === undefined ? (
          <p role="status" className="text-base text-muted-foreground">
            Reading the history…
          </p>
        ) : !history.length ? (
          <p className="text-base text-muted-foreground">The description has not been changed yet.</p>
        ) : (
          <Card render={<ol />} variant="list">
            {history.map((h) => (
              <li key={h.revision} className="space-y-2 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 text-sm">
                    {h.author?.name ?? 'Someone'}
                    <span className="text-muted-foreground">
                      {' '}
                      · {formatDistanceToNowStrict(h.savedAt, { addSuffix: true })}
                    </span>
                  </p>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={shown === h.revision}
                    onClick={() => setShown(shown === h.revision ? null : h.revision)}
                  >
                    {shown === h.revision ? 'Hide' : 'Show'}
                  </Button>
                  {onUse && (
                    <Button size="sm" variant="outline" onClick={() => onUse(h.description)}>
                      Edit from this
                    </Button>
                  )}
                </div>
                {shown === h.revision && <Markdown body={h.description} className="text-base" />}
              </li>
            ))}
          </Card>
        )}
      </DialogContent>
    </Dialog>
  );
}
