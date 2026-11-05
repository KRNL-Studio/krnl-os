import { useEffect, useState } from 'react';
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
import { setConfirmHost, type ConfirmAsk } from '@/lib/confirm';

/**
 * Asks before an action that cannot be taken back. The action runs once; the dialog stays open and
 * shows a pending state until it finishes, and reports a failure instead of closing.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive = false,
  onConfirm,
}: ConfirmAsk & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => unknown;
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
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && <AlertDialogDescription>{description}</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending} />
          <Button variant={destructive ? 'destructive' : 'default'} disabled={pending} onClick={() => void run()}>
            {pending ? 'Working…' : confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

type Shown = { ask: ConfirmAsk; answer: (yes: boolean) => void; open: boolean };

/** Mounted once, beside the toaster: shows what confirmAction (src/lib/confirm.ts) asks. */
export function ConfirmHost() {
  const [shown, setShown] = useState<Shown | null>(null);
  useEffect(() => {
    setConfirmHost((ask, answer) =>
      setShown((before) => {
        before?.answer(false);
        return { ask, answer, open: true };
      }),
    );
    return () => setConfirmHost(null);
  }, []);
  if (!shown) return null;
  const close = (yes: boolean) => {
    shown.answer(yes);
    // Keep the text while the dialog fades out.
    setShown({ ...shown, open: false });
  };
  return (
    <ConfirmDialog
      {...shown.ask}
      open={shown.open}
      onOpenChange={(open) => !open && close(false)}
      onConfirm={() => close(true)}
    />
  );
}
