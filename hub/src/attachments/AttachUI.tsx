import { useRef, useState } from 'react';
import { useConvex, useQuery } from 'convex/react';
import { Download, FileText, Paperclip, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Hint } from '@/components/Hint';
import { ConfirmDialog } from '@/components/ConfirmDialog';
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

/** A picture, drawn from its link when the reader may see it. */
function Picture({ file, onOpen }: { file: AttachedFile; onOpen: () => void }) {
  // A file on a message still on its way has no link yet.
  const shown = useQuery(api.filesAccess.read, file.sending ? 'skip' : { storageId: file.storageId });
  return (
    <Hint label={`${file.name} · ${formatSize(file.size)}`}>
      <Button
        type="button"
        variant="ghost"
        onClick={onOpen}
        disabled={file.sending}
        className="block h-auto overflow-hidden border-border bg-muted p-0"
        aria-label={`Open ${file.name}`}
      >
        {shown ? (
          <img
            src={shown.url}
            alt={file.name}
            loading="lazy"
            className="block max-h-60 max-w-full object-contain sm:max-w-sm"
          />
        ) : shown === undefined && !file.sending ? (
          <Skeleton className="h-24 w-36" />
        ) : (
          <span className="flex h-24 w-36 items-center justify-center px-2 text-xs text-subtle-foreground">
            {file.sending ? file.name : 'Unavailable'}
          </span>
        )}
      </Button>
    </Hint>
  );
}

/** The files a message or comment carries: pictures inline, other files as a row to download. Whoever may
 *  remove one gets a button for it, asked about first. */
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
  const remove = (file: F, className?: string) =>
    onRemove &&
    !file.sending &&
    (canRemove?.(file) ?? true) && (
      <Hint label="Remove file">
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={className}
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
            <li key={f.storageId} className="group/file relative">
              <Picture file={f} onOpen={() => void open(f)} />
              {remove(
                f,
                'absolute top-1 right-1 bg-background/90 opacity-0 group-hover/file:opacity-100 focus-visible:opacity-100 max-md:opacity-100',
              )}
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
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm" title={f.name}>
                  {f.name}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {f.sending ? 'Sending…' : formatSize(f.size)}
                </span>
              </span>
              <Hint label="Download">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`Download ${f.name}`}
                  onClick={() => void open(f)}
                  disabled={f.sending}
                >
                  <Download />
                </Button>
              </Hint>
              {remove(f)}
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? 'this file'}?`}
        description="The file is deleted for everyone. This cannot be undone."
        confirmLabel="Remove file"
        destructive
        onConfirm={async () => {
          if (!removing || !onRemove) return;
          try {
            await onRemove(removing);
            toast.success('File removed');
          } catch (error) {
            toast.error(readableError(error));
          }
        }}
      />
    </div>
  );
}
