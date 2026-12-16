import { useRef, useState, type ReactNode } from 'react';
import { useConvex, useQuery } from 'convex/react';
import { Download, FileText, FileX, MoreHorizontal, Paperclip, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Hint } from '@/components/Hint';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { MenuItems, type MenuItemSpec } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { readableError } from '@/lib/errors';
import { openFile, savedMessage } from '@/lib/openFile';
import { cn } from '@/lib/utils';
import { formatSize, isImage, type AttachedFile } from './files';
import type { Uploads } from './useUploads';

/** The paperclip that picks files from the device. */
export function AttachButton({
  uploads,
  disabled,
  label = 'Attach files',
  className,
  size = 'xs',
}: {
  uploads: Uploads;
  disabled?: boolean;
  label?: string;
  className?: string;
  size?: 'xs' | 'sm' | 'icon-sm';
}) {
  const input = useRef<HTMLInputElement>(null);
  if (!uploads.enabled) return null;
  return (
    <>
      <Hint
        label={`${label} (up to ${formatSize(uploads.limits?.maxBytes ?? 0)} each). You can also paste or drop them here.`}
      >
        <Button
          type="button"
          variant="ghost"
          size={size}
          className={className}
          aria-label={label}
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          <Paperclip />
          {size === 'sm' && label}
        </Button>
      </Hint>
      <Input
        ref={input}
        type="file"
        multiple
        tabIndex={-1}
        className="hidden"
        aria-label={label}
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = '';
          uploads.add(files);
        }}
      />
    </>
  );
}

/** The files waiting in a box: each with its progress, and a button to cancel or take it out. */
export function UploadTray({ uploads, className }: { uploads: Uploads; className?: string }) {
  if (!uploads.uploads.length && !uploads.refused.length) return null;
  return (
    <div className={cn('space-y-1.5', className)}>
      {uploads.uploads.length > 0 && (
        <ul aria-label="Files to attach" className="flex flex-wrap gap-2">
          {uploads.uploads.map((u) => (
            <li
              key={u.key}
              className={cn(
                'relative flex max-w-60 min-w-0 items-center gap-2 rounded-md border bg-background py-1 pr-8 pl-1.5',
                u.status === 'failed' && 'border-destructive',
              )}
            >
              {u.preview ? (
                <img src={u.preview} alt="" className="size-9 shrink-0 rounded object-cover" />
              ) : (
                <span
                  className="flex size-9 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground"
                  aria-hidden
                >
                  <FileText className="size-4" />
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium" title={u.name}>
                  {u.name}
                </span>
                <span className="block text-2xs text-muted-foreground">
                  {u.status === 'uploading'
                    ? u.waiting
                      ? 'Waiting to upload'
                      : `Uploading ${u.progress}%`
                    : u.status === 'failed'
                      ? 'Not uploaded'
                      : formatSize(u.size)}
                </span>
                {u.status === 'uploading' && (
                  <progress
                    className="mt-0.5 block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
                    value={u.progress}
                    max={100}
                    aria-label={`Uploading ${u.name}`}
                  />
                )}
                {u.error && (
                  <span role="alert" className="block text-2xs text-destructive">
                    {u.error}
                  </span>
                )}
              </span>
              <Hint label={u.status === 'uploading' ? 'Cancel upload' : 'Remove'}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="absolute top-1 right-1"
                  aria-label={u.status === 'uploading' ? `Cancel upload of ${u.name}` : `Remove ${u.name}`}
                  onClick={() => uploads.cancel(u.key)}
                >
                  <X />
                </Button>
              </Hint>
            </li>
          ))}
        </ul>
      )}
      {uploads.refused.length > 0 && (
        <div role="alert" className="flex items-start gap-2 text-xs text-destructive">
          <span className="min-w-0 flex-1">{uploads.refused.join(' ')}</span>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={uploads.dismissRefused}>
            <X />
          </Button>
        </div>
      )}
    </div>
  );
}

/** Open a file the core keeps, saying what happened where it did not open in a tab. */
function useOpen() {
  const backend = useConvex();
  return async (file: AttachedFile) => {
    try {
      const opened = await openFile(async () => {
        const current = await backend.query(api.filesAccess.read, { storageId: file.storageId });
        if (!current) throw new Error('This file is unavailable or you no longer have access.');
        return current.url;
      });
      if (opened.outcome === 'saved') toast.success(savedMessage(opened.name));
      if (opened.outcome === 'blocked')
        toast.error('Your browser blocked the file window. Allow pop-ups for KRNL OS and open the file again.');
    } catch (error) {
      toast.error(readableError(error));
    }
  };
}

/** A picture, drawn from its link when the reader may see it. Pressing it opens the file. */
function Picture({ file, onOpen }: { file: AttachedFile; onOpen: () => void }) {
  // A file on a message still on its way has no link yet.
  const shown = useQuery(api.filesAccess.read, file.sending ? 'skip' : { storageId: file.storageId });
  return (
    <Button
      type="button"
      variant="ghost"
      onClick={onOpen}
      disabled={file.sending}
      className="flex h-auto w-full items-center justify-center overflow-hidden rounded-none bg-muted p-0 hover:bg-muted"
      aria-label={`Open ${file.name}`}
    >
      {shown ? (
        <img src={shown.url} alt={file.name} loading="lazy" className="block max-h-60 max-w-full object-contain" />
      ) : shown === undefined && !file.sending ? (
        <Skeleton className="h-24 w-full rounded-none" />
      ) : (
        <span className="flex h-24 items-center justify-center px-2 text-xs text-subtle-foreground">
          {file.sending ? 'Sending…' : 'Unavailable'}
        </span>
      )}
    </Button>
  );
}

/** A file's name and size, then Download and, where it may go, Remove: the same row under a picture and for any
 *  other file. */
function FileFacts({ file, onOpen, remove }: { file: AttachedFile; onOpen: () => void; remove: ReactNode }) {
  return (
    <>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm" title={file.name}>
          {file.name}
        </span>
        <span className="block text-xs text-subtle-foreground">{file.sending ? 'Sending…' : formatSize(file.size)}</span>
      </span>
      <Hint label="Download">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Download ${file.name}`}
          onClick={onOpen}
          disabled={file.sending}
        >
          <Download />
        </Button>
      </Hint>
      {remove}
    </>
  );
}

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
 * The files a message or comment carries, or an issue holds: pictures framed with their name, size and Download,
 * other files as a row with the same. Pass `onRemove` only where the files are still being edited (an issue's own
 * files): each then gets a Remove button, asked about first. A message or comment that has been sent shows its files
 * as they are, and takes one off from its own menu (`useRemoveFiles`).
 */
export function AttachedFiles<F extends AttachedFile>({
  files,
  onRemove,
  canRemove,
  className,
}: {
  files: F[];
  onRemove?: (file: F) => Promise<unknown>;
  /** Which files the reader may remove; all of them, with `onRemove`, when left out. */
  canRemove?: (file: F) => boolean;
  className?: string;
}) {
  const open = useOpen();
  const [removing, setRemoving] = useState<F | null>(null);
  if (!files.length) return null;
  const pictures = files.filter((f) => isImage(f.contentType));
  const others = files.filter((f) => !isImage(f.contentType));
  const remove = (file: F) =>
    onRemove &&
    !file.sending &&
    (canRemove?.(file) ?? true) && (
      <Hint label="Remove file">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={`Remove ${file.name}`}
          onClick={() => setRemoving(file)}
        >
          <X />
        </Button>
      </Hint>
    );
  return (
    <div className={cn('mt-1.5 space-y-1.5', className)}>
      {pictures.length > 0 && (
        <ul aria-label="Pictures" className="flex flex-wrap gap-2">
          {pictures.map((f) => (
            <li
              key={f.storageId}
              data-attached-picture
              className="w-full max-w-sm min-w-0 overflow-hidden rounded-lg bg-card ring-1 ring-border"
            >
              <Picture file={f} onOpen={() => void open(f)} />
              <div className="flex min-w-0 items-center gap-2 border-t px-2 py-1.5">
                <FileFacts file={f} onOpen={() => void open(f)} remove={remove(f)} />
              </div>
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul aria-label="Files" className="space-y-1">
          {others.map((f) => (
            <li
              key={f.storageId}
              className="flex max-w-md min-w-0 items-center gap-2 rounded-md border bg-background px-2 py-1.5"
            >
              <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <FileFacts file={f} onOpen={() => void open(f)} remove={remove(f)} />
            </li>
          ))}
        </ul>
      )}
      <RemoveFileDialog file={removing} onClose={() => setRemoving(null)} onRemove={onRemove} />
    </div>
  );
}

/**
 * Taking a file off a message or comment that has been sent: from the post's own "⋯" menu, never from a "×" on the
 * file, which reads as the composer's "leave this out". One file gives "Remove <name>"; several give a "Remove a file"
 * submenu. Each is asked about first. Render `dialog` beside the menu.
 */
export function useRemoveFiles<F extends AttachedFile>(
  files: F[],
  onRemove: ((file: F) => Promise<unknown>) | undefined,
  canRemove?: (file: F) => boolean,
): { items: MenuItemSpec[]; dialog: ReactNode } {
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
  return { items, dialog: <RemoveFileDialog file={removing} onClose={() => setRemoving(null)} onRemove={onRemove} /> };
}

/** The "⋯" on a sent comment that holds Remove for its files. It shows only to someone who may remove one. */
export function SentFilesMenu<F extends AttachedFile>({
  files,
  onRemove,
  canRemove,
  label,
  className,
}: {
  files: F[];
  onRemove: (file: F) => Promise<unknown>;
  canRemove?: (file: F) => boolean;
  /** The trigger's name, saying which post it is for. */
  label: string;
  className?: string;
}) {
  const { items, dialog } = useRemoveFiles(files, onRemove, canRemove);
  return (
    <>
      {items.length > 0 && (
        <DropdownMenu>
          <Hint label="More actions">
            <DropdownMenuTrigger
              render={<Button type="button" variant="ghost" size="icon-xs" aria-label={label} className={className} />}
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" width="md">
            <MenuItems items={items} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {dialog}
    </>
  );
}
