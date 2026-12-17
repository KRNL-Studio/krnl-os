import { useState, type ReactNode, type RefObject } from 'react';
import { FileX } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { readableError } from '@/lib/errors';
import type { AttachedFile } from './files';

/** Taking a file away, asked about first: it is deleted for everyone. */
function RemoveFileDialog<F extends AttachedFile>({
  file,
  open,
  onClose,
  onRemove,
  returnFocus,
}: {
  file: F | null;
  open: boolean;
  onClose: () => void;
  onRemove?: (file: F) => Promise<unknown>;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      finalFocus={returnFocus}
      title={`Remove ${file?.name ?? 'this file'}?`}
      description="The file is deleted for everyone. This cannot be undone."
      confirmLabel="Remove file"
      destructive
      onConfirm={async () => {
        if (!file || !onRemove) return;
        try {
          await onRemove(file);
          toast.success('File removed');
        } catch (error) {
          toast.error(readableError(error));
        }
      }}
    />
  );
}

/**
 * Taking a file off a message or comment that has been sent: from the post's own "⋯" menu, never from a "×" on the
 * file, which reads as the composer's "leave this out". One file gives "Remove <name>"; several give a "Remove a file"
 * submenu. Each is asked about first. Render `dialog` beside the menu: it is null while no file can be removed.
 * `returnFocus` is where focus goes once the question closes: the menu that asked has closed by then, and a "⋯" shown
 * only on hover could not take it.
 */
export function useRemoveFiles<F extends AttachedFile>(
  files: F[],
  onRemove: ((file: F) => Promise<unknown>) | undefined,
  canRemove?: (file: F) => boolean,
  returnFocus?: RefObject<HTMLElement | null>,
): { items: MenuItemSpec[]; ask: (file: F) => void; dialog: ReactNode } {
  // The file asked about stays after the question closes, so the dialog is not taken away in the render that closes
  // it (the last file removed leaves nothing to remove): it fades out, and focus goes back.
  const [removing, setRemoving] = useState<{ file: F; open: boolean } | null>(null);
  const ask = (file: F) => setRemoving({ file, open: true });
  const removable = onRemove ? files.filter((f) => !f.sending && (canRemove?.(f) ?? true)) : [];
  const item = (f: F, label: string): MenuItemSpec => ({
    id: `remove-file-${f.storageId}`,
    label,
    icon: FileX,
    danger: true,
    onSelect: () => ask(f),
  });
  const items: MenuItemSpec[] =
    removable.length === 0
      ? []
      : removable.length === 1
        ? [item(removable[0], `Remove ${removable[0].name}`)]
        : [{ id: 'remove-file', label: 'Remove a file', icon: FileX, items: removable.map((f) => item(f, f.name)) }];
  return {
    items,
    ask,
    // Only where a file can be removed (or one has been asked about): a feed of messages without files mounts no
    // dialog per message.
    dialog:
      removable.length > 0 || removing ? (
        <RemoveFileDialog
          file={removing?.file ?? null}
          open={!!removing?.open}
          onClose={() => setRemoving((r) => r && { ...r, open: false })}
          onRemove={onRemove}
          returnFocus={returnFocus}
        />
      ) : null,
  };
}
