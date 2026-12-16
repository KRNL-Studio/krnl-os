import { useRef, useState, type RefObject } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { DeleteTarget } from '@/components/DeleteForeverDialog';
import { errorText } from '@/lib/errors';
import { plural, skippedText } from '@/lib/selection';
import { cannotUndo, countOf } from '@/lib/deleteForever';

/**
 * Deletes several things for good (KOB-146). It names them, says which may not go and why, and what goes with the
 * rest, and asks for how many to be typed rather than each name. Each is deleted by its own rule; the server skips
 * one that may not go.
 */
export function DeleteManyDialog({
  workspaceId,
  targets,
  nameOf,
  open,
  onOpenChange,
  onDeleted,
  archived,
}: {
  workspaceId: Id<'workspaces'>;
  targets: DeleteTarget[];
  nameOf: (id: string) => string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted?: () => void;
  /** Every one is archived already, as in an Archive view, so the warning does not suggest archiving them. */
  archived?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  // Cancel takes the focus first, not the count field: Enter or a stray key never starts a delete.
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <AlertDialogContent initialFocus={cancel}>
        {open && (
          <Confirm
            workspaceId={workspaceId}
            targets={targets}
            nameOf={nameOf}
            archived={!!archived}
            busy={busy}
            setBusy={setBusy}
            cancelRef={cancel}
            onDeleted={() => {
              onOpenChange(false);
              onDeleted?.();
            }}
          />
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Confirm({
  workspaceId,
  targets: chosen,
  nameOf,
  archived,
  busy,
  setBusy,
  onDeleted,
  cancelRef,
}: {
  workspaceId: Id<'workspaces'>;
  targets: DeleteTarget[];
  nameOf: (id: string) => string;
  archived: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onDeleted: () => void;
  cancelRef: RefObject<HTMLButtonElement | null>;
}) {
  // The ones chosen when it opened: a list that changes underneath does not change what is being confirmed.
  const [targets] = useState(chosen);
  const preview = useQuery(api.deleteForever.whatGoesMany, { workspaceId, targets });
  const removeMany = useMutation(api.deleteForever.removeMany);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const what = countOf(targets);

  const items = preview?.items ?? [];
  const going = items.filter((i) => !i.refused);
  const staying = items.filter((i) => i.refused);
  const n = targets.length;
  const matches = typed.trim() === String(n);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError('');
    try {
      const r = await removeMany({ workspaceId, targets, confirm: typed.trim() });
      const notes = [
        r.going ? `${r.going === 1 ? 'One is' : `${r.going} are`} still going, in the background.` : '',
        r.skipped.length ? `Skipped ${skippedText(r.skipped, (s) => nameOf(s.id))}` : '',
      ].filter(Boolean);
      (r.done ? toast.success : toast.error)(`${countOf(targets, r.done)} deleted for good`, notes.length ? { description: notes.join(' ') } : undefined);
      setBusy(false);
      onDeleted();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  // One form while the count loads and after, so Cancel is the same button and keeps the focus it opened with.
  return (
    <form onSubmit={submit} className="grid gap-4">
      <AlertDialogHeader>
        <AlertDialogTitle>
          Delete {what} forever{preview === undefined ? '' : '?'}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {preview === undefined
            ? 'Counting what goes with them…'
            : going.length
              ? cannotUndo(targets.map((t) => t.kind), archived)
              : 'None of these can be deleted for good by you.'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {going.length > 0 && (
        <div className="grid gap-1.5 text-sm">
          <p className="font-medium">What goes</p>
          <p className="break-words text-muted-foreground">
            {going.slice(0, 8).map((i) => `“${i.name}”`).join(', ')}
            {going.length > 8 && ` and ${going.length - 8} more`}
          </p>
          {(preview!.goes.length > 0 || preview!.files > 0) && (
            <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
              {preview!.goes.map((g) => (
                <li key={g.words}>
                  {g.count} {g.words}
                </li>
              ))}
              {preview!.files > 0 && <li>{plural(preview!.files, 'file')}</li>}
            </ul>
          )}
          {preview!.more && <p className="text-muted-foreground">There is more than this. The count stops early on something this big.</p>}
        </div>
      )}
      {staying.length > 0 && (
        <div className="grid gap-1.5 text-sm">
          <p className="font-medium">What stays</p>
          <ul className="space-y-0.5 text-muted-foreground">
            {staying.map((i) => (
              <li key={i.id} className="break-words">
                “{i.name}”: {i.refused}
              </li>
            ))}
          </ul>
        </div>
      )}
      {going.length > 0 && (
        <div className="grid gap-1.5">
          <Label htmlFor="delete-many-confirm">Type {n} to confirm</Label>
          <Input
            id="delete-many-confirm"
            inputMode="numeric"
            autoComplete="off"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            disabled={busy}
          />
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel ref={cancelRef} type="button" disabled={busy}>
          {going.length || preview === undefined ? 'Cancel' : 'Close'}
        </AlertDialogCancel>
        {going.length > 0 && (
          <Button type="submit" variant="danger" disabled={!matches || busy}>
            {busy ? 'Deleting…' : 'Delete forever'}
          </Button>
        )}
      </AlertDialogFooter>
    </form>
  );
}
