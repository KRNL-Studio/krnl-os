import { useState, type FormEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { errorText } from '@/lib/errors';

/** Asks for one name. It stays open, with the name in it, when `onSave` fails. */
export function NameDialog({
  title,
  said,
  label,
  verb,
  value = '',
  maxLength,
  onSave,
  onClose,
}: {
  title: string;
  said?: ReactNode;
  /** What is being named, such as "Folder name". */
  label: string;
  verb: string;
  value?: string;
  maxLength?: number;
  onSave: (name: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(value);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await onSave(name.trim());
      onClose();
    } catch (err) {
      toast.error(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <form onSubmit={(e) => void submit(e)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            {said && <DialogDescription>{said}</DialogDescription>}
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="name-dialog" className="sr-only">
              {label}
            </Label>
            <Input id="name-dialog" value={name} maxLength={maxLength} onChange={(e) => setName(e.target.value)} placeholder={label} autoFocus />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!name.trim() || busy}>
              {verb}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
