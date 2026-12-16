import { useState, type ReactNode } from 'react';
import { FileX } from 'lucide-react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { readableError } from '@/lib/errors';
import type { AttachedFile } from './files';

/** Taking a file away, asked about first: it is deleted for everyone. */
function RemoveFileDialog<F extends AttachedFile>({
  file,
  onClose,
  onRemove,
}: {
  file: F | null;
  onClose: () => void;
  onRemove?: (file: F) => Promise<unknown>;
}) {
  return (
    <ConfirmDialog
      open={file !== null}
      onOpenChange={(open) => !open && onClose()}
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
 */
export function useRemoveFiles<F extends AttachedFile>(
  files: F[],
  onRemove: ((file: F) => Promise<unknown>) | undefined,
  canRemove?: (file: F) => boolean,
): { items: MenuItemSpec[]; ask: (file: F) => void; dialog: ReactNode } {
  const [removing, setRemoving] = useState<F | null>(null);
  const removable = onRemove ? files.filter((f) => !f.sending && (canRemove?.(f) ?? true)) : [];
  const item = (f: F, label: string): MenuItemSpec => ({
    id: `remove-file-${f.storageId}`,
    label,
    icon: FileX,
    danger: true,
    onSelect: () => setRemoving(f),
  });
  const items: MenuItemSpec[] =
    removable.length === 0
      ? []
      : removable.length === 1
        ? [item(removable[0], `Remove ${removable[0].name}`)]
        : [{ id: 'remove-file', label: 'Remove a file', icon: FileX, items: removable.map((f) => item(f, f.name)) }];
  return {
    items,
    ask: setRemoving,
    // Only where a file can be removed (or one is being asked about): a feed of messages without files mounts no
    // dialog per message.
    dialog:
      removable.length > 0 || removing ? (
        <RemoveFileDialog file={removing} onClose={() => setRemoving(null)} onRemove={onRemove} />
      ) : null,
  };
}
