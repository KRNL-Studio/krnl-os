import { useEffect, useState, type ComponentProps } from 'react';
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
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  destructive = false,
  finalFocus,
  contentClassName,
  onConfirm,
}: ConfirmAsk & {
  /** What not confirming keeps, when "Cancel" would be unclear: "Keep it open". */
  cancelLabel?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => unknown;
  finalFocus?: ComponentProps<typeof AlertDialogContent>['finalFocus'];
  contentClassName?: string;
}) {
  const [pending, setPending] = useState(false);
  const run = async () => {
    if (pending) return;
    setPending(true);
    try {
      await onConfirm();
      onOpenChange(false);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setPending(false);
    }
  };
  return (
    <AlertDialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <AlertDialogContent aria-busy={pending || undefined} finalFocus={finalFocus} className={contentClassName}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <Button variant={destructive ? 'destructive' : 'default'} disabled={pending} onClick={() => void run()}>
            {pending ? 'Working…' : confirmLabel}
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
