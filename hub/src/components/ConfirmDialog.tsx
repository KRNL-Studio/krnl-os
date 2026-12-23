import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { toast } from 'sonner';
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
import { errorText } from '@/lib/errors';
import { answerConfirm, setConfirmHost, type ConfirmAsk } from '@/lib/confirm';

/**
 * Asks before an action that cannot be taken back. The action runs once; the dialog stays open and
 * shows a pending state until it finishes, and reports a failure instead of closing. Cancel comes first,
 * so it, not the action, takes the focus. Rendered inside another dialog it is nested there, so Escape
 * closes only this. `finalFocus` is where focus goes after it closes (default: what opened it).
 *
 * While the action only waits for something before it changes anything (a message still sending, before it can be
 * deleted), the caller sets `waiting` to the line that says so: Cancel and Escape still close the dialog then, and
 * the action, told through its signal, does nothing.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  destructive = false,
  requiresServer = true,
  finalFocus,
  waiting,
  onConfirm,
}: ConfirmAsk & {
  /** What not confirming keeps, when "Cancel" would be unclear: "Keep it open". */
  cancelLabel?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (signal: AbortSignal) => unknown;
  finalFocus?: ComponentProps<typeof AlertDialogContent>['finalFocus'];
  /** What the action is waiting for, while it has changed nothing yet. */
  waiting?: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const running = useRef<AbortController | null>(null);
  const run = async () => {
    if (pending) return;
    const ask = new AbortController();
    running.current = ask;
    setPending(true);
    try {
      await onConfirm(ask.signal);
      if (!ask.signal.aborted) onOpenChange(false);
    } catch (e) {
      if (!ask.signal.aborted) toast.error(errorText(e));
    } finally {
      if (running.current === ask) {
        running.current = null;
        setPending(false);
      }
    }
  };
  const cancellable = !pending || !!waiting;
  const close = (next: boolean) => {
    if (!cancellable) return;
    running.current?.abort();
    running.current = null;
    setPending(false);
    onOpenChange(next);
  };
  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent aria-busy={pending || undefined} finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
          {/* Always there, so a screen reader hears the line when it appears. */}
          <p role="status" className="text-sm text-muted-foreground empty:hidden">
            {pending && waiting}
          </p>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={!cancellable}>{cancelLabel}</AlertDialogCancel>
          <Button requiresServer={requiresServer} variant={destructive ? 'danger' : 'primary'} disabled={pending} onClick={() => void run()}>
            {pending ? (waiting ? 'Waiting…' : 'Working…') : confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Mounted once, beside the toaster: shows what confirmAction (src/lib/confirm.ts) asks. */
export function ConfirmHost() {
  const [shown, setShown] = useState<{ ask: ConfirmAsk; open: boolean } | null>(null);
  useEffect(() => {
    setConfirmHost((ask) => setShown({ ask, open: true }));
    return () => setConfirmHost(null);
  }, []);
  if (!shown) return null;
  return (
    <ConfirmDialog
      {...shown.ask}
      open={shown.open}
      onOpenChange={(open) => {
        if (open) return;
        // Confirming answered already; this answers Cancel and Escape. Keep the text while the dialog fades out.
        answerConfirm(false);
        setShown((s) => s && { ...s, open: false });
      }}
      onConfirm={() => answerConfirm(true)}
    />
  );
}
