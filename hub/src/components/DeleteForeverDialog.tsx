import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { useMutation, useQuery } from 'convex/react';
import type { FunctionArgs } from 'convex/server';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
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
import { errorText } from '@/lib/errors';
import { cannotUndo, typesName } from '@/lib/deleteForever';

export type DeleteTarget = FunctionArgs<typeof api.deleteForever.remove>['target'];

/**
 * Deletes something for good (KOB-35): says what goes with it and what stays. A project or a database asks for
 * its name to be typed; anything else, an issue included, is a plain confirm (spec 3.11).
 * The server decides who may; when it refuses, the dialog says why and offers nothing to press.
 */
export function DeleteForeverDialog({
  target,
  open,
  onOpenChange,
  onDeleted,
  onDeleting,
  before,
  archived,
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
  /** It is archived already, as in an Archive view, so the warning does not suggest archiving it. */
  archived?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  // Cancel takes the focus first, not the name field or Delete forever: Enter or a stray key never starts a delete.
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next);
      }}
    >
      <AlertDialogContent initialFocus={cancel}>
        {open && (
          <Confirm
            target={target}
            before={before}
            archived={!!archived}
            busy={busy}
            setBusy={setBusy}
            onDeleting={onDeleting}
            onCancel={() => onOpenChange(false)}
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
  target,
  before,
  archived,
  busy,
  setBusy,
  onDeleting,
  onCancel,
  onDeleted,
  cancelRef,
}: {
  target: DeleteTarget;
  before?: ReactNode;
  archived: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onDeleting?: (going: boolean) => void;
  onCancel: () => void;
  onDeleted: () => void;
  cancelRef: RefObject<HTMLButtonElement | null>;
}) {
  const preview = useQuery(api.deleteForever.whatGoes, { target });
  const remove = useMutation(api.deleteForever.remove);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');

  const name = preview?.name ?? '';
  const refused = preview?.refused;
  // Only a project or a database asks for its name. For the rest the name the server sent is the confirmation:
  // both backends check `confirm` against it, so it is sent as it came.
  const typing = typesName(target.kind);
  const matches = !!preview && (!typing || typed.trim() === name.trim());
  // A project already being deleted: still going (the server refuses to start it twice), or stopped part way, when
  // confirming carries it on.
  const going = !!preview?.deleting && !!refused;
  const resuming = !!preview?.deleting && !refused;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError('');
    onDeleting?.(true);
    try {
      const { done } = await remove({ target, confirm: typing ? typed : name });
      toast.success(done ? `${name} is deleted for good` : `${name} is going. The rest is deleted in the background.`);
      setBusy(false);
      onDeleted();
    } catch (err) {
      onDeleting?.(false);
      setError(errorText(err));
      setBusy(false);
    }
  };

  // One form whatever the preview says, so Cancel is the same button while it loads and after: it has the focus from
  // the moment the question opens.
  return (
    <form onSubmit={submit} className="grid gap-4">
      <AlertDialogHeader>
        <AlertDialogTitle className="break-words">
          {!preview
            ? 'Delete forever'
            : going
              ? `“${name}” is being deleted for good`
              : resuming
                ? `Finish deleting “${name}”?`
                : `Delete “${name}” forever?`}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {preview === undefined
            ? 'Counting what goes with it…'
            : preview === null
              ? busy
                ? 'Deleting…'
                : 'It has gone already, or you cannot see it.'
              : going
                ? 'It carries on by itself, and cannot be stopped or undone.'
                : resuming
                  ? 'Deleting it for good started and stopped part way. What went is gone for good; finishing deletes the rest.'
                  : refused
                    ? 'You cannot delete this for good.'
                    : cannotUndo(target.kind, archived)}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {preview && before}
      {!preview || going ? null : refused ? (
        <p role="alert" className="text-sm text-destructive">
          {refused}
        </p>
      ) : (
        <>
          <div className="grid gap-1.5 text-sm">
            {preview.goes.length || preview.files ? (
              <>
                <p className="font-medium">{resuming ? 'What is left' : 'Also deleted'}</p>
                <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                  {preview.goes.map((g) => (
                    <li key={g.words}>
                      {g.count} {g.words}
                    </li>
                  ))}
                  {preview.files > 0 && (
                    <li>
                      {preview.files} {preview.files === 1 ? 'file' : 'files'}
                    </li>
                  )}
                </ul>
              </>
            ) : (
              <p className="break-words text-muted-foreground">
                {resuming ? `Only “${name}” itself is left.` : `Only “${name}” itself is deleted.`}
              </p>
            )}
            {preview.more && (
              <p className="text-muted-foreground">
                There is more than this. The count stops early on something this big.
              </p>
            )}
            {preview.pages.length > 0 && (
              <p className="text-muted-foreground">
                Pages beneath it include{' '}
                {preview.pages
                  .slice(0, 5)
                  .map((p) => `“${p}”`)
                  .join(', ')}
                .
              </p>
            )}
            {preview.stays.map((s) => (
              <p key={s} className="text-muted-foreground">
                {s}
              </p>
            ))}
          </div>
          {typing && (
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
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel
          ref={cancelRef}
          type="button"
          disabled={busy && !!preview}
          // Gone already: Close shuts it straight away, even while a delete is still finishing.
          onClick={preview === null ? onCancel : undefined}
        >
          {preview === null || refused ? 'Close' : 'Cancel'}
        </AlertDialogCancel>
        {preview && !refused && (
          <Button type="submit" variant="danger" disabled={!matches || busy}>
            {busy ? 'Deleting…' : resuming ? 'Finish deleting' : 'Delete forever'}
          </Button>
        )}
      </AlertDialogFooter>
    </form>
  );
}
