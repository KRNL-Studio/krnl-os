import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import type { FunctionArgs } from 'convex/server';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';

export type DeleteTarget = FunctionArgs<typeof api.deleteForever.remove>['target'];

/**
 * Deletes something for good (KOB-35): says what goes with it and what stays, and asks for its name.
 * The server decides who may; when it refuses, the dialog says why and offers nothing to press.
 */
export function DeleteForeverDialog({
  target,
  open,
  onOpenChange,
  onDeleted,
  onDeleting,
  before,
}: {
  target: DeleteTarget;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
  /** Called as the delete is sent (true) and if it fails (false), so a page showing the thing can stop asking the
   *  server about it first. Its queries would fail the moment it goes. */
  onDeleting?: (going: boolean) => void;
  /** What to settle first, shown above the rest: a project's move and its what changed? links. */
  before?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-md">
        {open && (
          <Confirm
            target={target}
            before={before}
            busy={busy}
            setBusy={setBusy}
            onDeleting={onDeleting}
            onCancel={() => onOpenChange(false)}
            onDeleted={() => {
              onOpenChange(false);
              onDeleted?.();
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Confirm({
  target,
  before,
  busy,
  setBusy,
  onDeleting,
  onCancel,
  onDeleted,
}: {
  target: DeleteTarget;
  before?: ReactNode;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onDeleting?: (going: boolean) => void;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const preview = useQuery(api.deleteForever.whatGoes, { target });
  const remove = useMutation(api.deleteForever.remove);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');

  if (preview === undefined)
    return (
      <DialogHeader>
        <DialogTitle>Delete forever</DialogTitle>
        <DialogDescription>Counting what goes with it…</DialogDescription>
      </DialogHeader>
    );
  if (preview === null)
    return (
      <>
        <DialogHeader>
          <DialogTitle>Delete forever</DialogTitle>
          <DialogDescription>{busy ? 'Deleting…' : 'It has gone already, or you cannot see it.'}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={onCancel}>
            Close
          </Button>
        </DialogFooter>
      </>
    );

  const { name, refused, goes, files, more, pages, stays } = preview;
  const matches = typed.trim() === name.trim();
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError('');
    onDeleting?.(true);
    try {
      const { done } = await remove({ target, confirm: typed });
      toast.success(done ? `${name} is deleted for good` : `${name} is going. The rest is deleted in the background.`);
      setBusy(false);
      onDeleted();
    } catch (err) {
      onDeleting?.(false);
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="grid gap-4">
      <DialogHeader>
        <DialogTitle className="break-words">Delete “{name}” forever?</DialogTitle>
        <DialogDescription>
          {refused ? 'You cannot delete this for good.' : 'This cannot be undone. Archiving can, if you are not sure.'}
        </DialogDescription>
      </DialogHeader>
      {before}
      {refused ? (
        <p role="alert" className="text-sm text-destructive">
          {refused}
        </p>
      ) : (
        <>
          <div className="grid gap-1.5 text-sm">
            <p className="font-medium">What goes with it</p>
            {goes.length || files ? (
              <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                {goes.map((g) => (
                  <li key={g.words}>
                    {g.count} {g.words}
                  </li>
                ))}
                {files > 0 && (
                  <li>
                    {files} {files === 1 ? 'file' : 'files'}
                  </li>
                )}
              </ul>
            ) : (
              <p className="text-muted-foreground">Nothing else.</p>
            )}
            {more && (
              <p className="text-muted-foreground">
                There is more than this. The count stops early on something this big.
              </p>
            )}
            {pages.length > 0 && (
              <p className="text-muted-foreground">
                Pages beneath it include{' '}
                {pages
                  .slice(0, 5)
                  .map((p) => `“${p}”`)
                  .join(', ')}
                .
              </p>
            )}
            {stays.map((s) => (
              <p key={s} className="text-muted-foreground">
                {s}
              </p>
            ))}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="delete-forever-confirm">
              Type <span className="font-mono">{name}</span> to confirm
            </Label>
            <Input
              id="delete-forever-confirm"
              value={typed}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
          {refused ? 'Close' : 'Cancel'}
        </Button>
        {!refused && (
          <Button type="submit" variant="destructive" disabled={!matches || busy}>
            {busy ? 'Deleting…' : 'Delete forever'}
          </Button>
        )}
      </DialogFooter>
    </form>
  );
}
