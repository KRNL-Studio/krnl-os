import { useRef, type ReactNode } from 'react';
import { useConvex, useQuery } from 'convex/react';
import { Download, FileText, MoreHorizontal, Paperclip, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Hint } from '@/components/Hint';
import { MenuItems } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { readableError } from '@/lib/errors';
import { openFile, savedMessage } from '@/lib/openFile';
import { pictureAt } from '@/lib/pictures';
import { cn } from '@/lib/utils';
import { formatSize, isImage, type AttachedFile } from './files';
import type { Uploads } from './useUploads';
import { useRemoveFiles } from './useRemoveFiles';

/** The paperclip that picks files from the device. */
export function AttachButton({
  uploads,
  disabled,
  label = 'Attach files',
  accessibleLabel = label,
  className,
  size = 'xs',
}: {
  uploads: Uploads;
  disabled?: boolean;
  label?: string;
  accessibleLabel?: string;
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
          aria-label={accessibleLabel}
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
        aria-label={accessibleLabel}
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
                  {/* A picture on its way is an empty frame. */}
                  {!isImage(u.contentType) && <FileText className="size-4" />}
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
      className="flex h-60 w-full items-center justify-center overflow-hidden rounded-none bg-muted p-0 hover:bg-muted"
      aria-label={`Open ${file.name}`}
    >
      {/* A picture on its way is an empty frame: the row under it says "Sending…". */}
      {file.sending ? null : shown ? (
        // The frame is `max-w-md` by `h-60`.
        <img
          src={pictureAt(shown.url, 448, 240)}
          alt={file.name}
          loading="lazy"
          className="block size-full object-scale-down"
        />
      ) : shown === undefined ? (
        <Skeleton className="size-full rounded-none" />
      ) : (
        <span className="flex h-24 items-center justify-center px-2 text-xs text-subtle-foreground">Unavailable</span>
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
        <span className="block text-xs text-subtle-foreground">
          {file.sending ? 'Sending…' : file.size == null ? 'Unknown size' : formatSize(file.size)}
        </span>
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
  const removal = useRemoveFiles(files, onRemove, canRemove);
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
          onClick={() => removal.ask(file)}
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
              className="w-full max-w-md min-w-0 overflow-hidden rounded-md border bg-background"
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
      {removal.dialog}
    </div>
  );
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
