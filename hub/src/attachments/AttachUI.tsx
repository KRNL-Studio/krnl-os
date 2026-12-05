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
import { errorText } from '@/lib/errors';
import { openFile, savedMessage } from '@/lib/openFile';
import { cn } from '@/lib/utils';
import { useLocality } from '@/shell/locality';
import { formatSize, isImage, type AttachedFile } from './files';
import type { Upload, Uploads } from './useUploads';
import './attachments.css';

/*
 * Files in chat and on issues, drawn in the overhaul's look (docs/design/kernel-ui-spec.md 3.8, 3.12, 3.15):
 * hairline chips and rows on the ground they sit on, text-3 metadata, ink progress, and danger only for a file
 * that failed. Nothing here is orange: an attachment never waits on the viewer.
 */

/** The paperclip that picks files from the device. `label` shows beside the icon; `iconOnly` keeps it in a Hint. */
export function AttachButton({
  uploads,
  disabled,
  label = 'Attach files',
  iconOnly = false,
  className,
}: {
  uploads: Uploads;
  disabled?: boolean;
  label?: string;
  iconOnly?: boolean;
  className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  if (!uploads.enabled) return null;
  const hint = `${label}, up to ${formatSize(uploads.limits?.maxBytes ?? 0)} each. You can also paste or drop them`;
  return (
    <>
      <Hint label={hint}>
        <Button
          type="button"
          variant="ghost"
          size={iconOnly ? 'icon-sm' : 'xs'}
          className={cn(iconOnly ? 'touch-face text-faint-foreground' : 'text-subtle-foreground', className)}
          aria-label={label}
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          <Paperclip />
          {!iconOnly && label}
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

/** What a chip says under its name: how far it got, or its size once it is up. */
function uploadMeta(u: Upload): string {
  if (u.status === 'failed') return 'Not uploaded';
  if (u.status === 'uploading') return u.waiting ? 'Waiting' : `${u.progress}%`;
  return formatSize(u.size);
}

/** One file in the box: a 32 px chip with its picture or icon, its name, its progress and a way to take it out. */
function UploadChip({ upload: u, onCancel }: { upload: Upload; onCancel: () => void }) {
  const failed = u.status === 'failed';
  const uploading = u.status === 'uploading';
  return (
    <li
      data-slot="upload-chip"
      data-status={u.status}
      className={cn(
        'relative flex h-8 max-w-64 min-w-0 items-center gap-2 overflow-hidden rounded-md border pr-0.5 pl-1',
        failed ? 'border-danger-fg' : 'border-border-strong',
      )}
    >
      {u.preview ? (
        <img src={u.preview} alt="" className="size-6 shrink-0 rounded-xs object-cover" />
      ) : (
        <span className="flex size-6 shrink-0 items-center justify-center rounded-xs bg-fill-hover" aria-hidden>
          <FileText className="size-3.5 text-faint-foreground" />
        </span>
      )}
      <span className="min-w-0 truncate text-xs font-medium text-foreground">{u.name}</span>
      <span className={cn('shrink-0 text-xs tabular-nums', failed ? 'text-danger-fg' : 'text-subtle-foreground')}>
        {uploadMeta(u)}
      </span>
      <Hint label={uploading ? 'Cancel upload' : 'Remove'}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="touch-face shrink-0 text-faint-foreground"
          aria-label={uploading ? `Cancel upload of ${u.name}` : `Remove ${u.name}`}
          onClick={onCancel}
        >
          <X />
        </Button>
      </Hint>
      {uploading && (
        <span
          role="progressbar"
          aria-label={`Uploading ${u.name}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={u.progress}
          className="absolute inset-x-0 bottom-0 h-0.5 bg-fill-selected"
        >
          <span className="upload-progress block h-full bg-foreground" style={{ width: `${u.progress}%` }} />
        </span>
      )}
    </li>
  );
}

/** The files waiting in a box: each with its progress, and a button to cancel or take it out. A file that did not
 *  go up, and files the box refused, say why on one line each in the danger colour. */
export function UploadTray({ uploads, className }: { uploads: Uploads; className?: string }) {
  if (!uploads.uploads.length && !uploads.refused.length) return null;
  const errors = uploads.uploads.filter((u) => u.error);
  return (
    <div data-slot="upload-tray" className={cn('flex flex-col gap-2', className)}>
      {uploads.uploads.length > 0 && (
        <ul aria-label="Files to attach" className="flex flex-wrap gap-2">
          {uploads.uploads.map((u) => (
            <UploadChip key={u.key} upload={u} onCancel={() => uploads.cancel(u.key)} />
          ))}
        </ul>
      )}
      {errors.map((u) => (
        <p key={u.key} role="alert" className="text-xs break-words text-danger-fg">
          {u.name}: {u.error}
        </p>
      ))}
      {uploads.refused.length > 0 && (
        <div role="alert" className="flex items-start gap-2 text-xs text-danger-fg">
          <span className="min-w-0 flex-1 pt-1 break-words">{uploads.refused.join(' ')}</span>
          <Hint label="Dismiss">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="touch-face text-faint-foreground"
              aria-label="Dismiss"
              onClick={uploads.dismissRefused}
            >
              <X />
            </Button>
          </Hint>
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
      toast.error(errorText(error));
    }
  };
}

/** A picture, drawn from its link when the reader may see it. While the link comes it is a skeleton the size of
 *  a small picture; one still on its way shows its name. */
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
        className="attached-picture h-auto overflow-hidden rounded-lg border-border p-0 hover:bg-transparent"
        aria-label={`Open ${file.name}`}
      >
        {shown ? (
          <img src={shown.url} alt={file.name} loading="lazy" className="block max-h-60 max-w-full object-contain" />
        ) : shown === undefined && !file.sending ? (
          <Skeleton className="h-24 w-36" />
        ) : (
          <span className="flex h-24 w-36 items-center justify-center px-2 text-xs font-normal text-subtle-foreground">
            <span className="truncate">{file.sending ? file.name : 'Unavailable'}</span>
          </span>
        )}
      </Button>
    </Hint>
  );
}

/** The files a message or comment carries: pictures inline, other files as a 36 px row to download. Whoever may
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
  // A local workspace has one person in it, so there is no "everyone" to delete it for.
  const local = useLocality() === 'local';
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
          className={cn('touch-face text-faint-foreground', className)}
          aria-label={`Remove ${file.name}`}
          aria-haspopup="dialog"
          onClick={() => setRemoving(file)}
        >
          <X />
        </Button>
      </Hint>
    );
  return (
    <div data-slot="attached-files" className={cn('mt-2 flex flex-col gap-2', className)}>
      {pictures.length > 0 && (
        <ul aria-label="Pictures" className="flex flex-wrap gap-2">
          {pictures.map((f) => (
            <li key={f.storageId} className="group/file relative max-w-full">
              <Picture file={f} onOpen={() => void open(f)} />
              {remove(
                f,
                'absolute top-1 right-1 bg-popover opacity-0 shadow-float group-hover/file:opacity-100 focus-visible:opacity-100 max-md:opacity-100',
              )}
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul aria-label="Files" className="flex flex-col gap-1">
          {others.map((f) => (
            <li
              key={f.storageId}
              data-slot="attached-file"
              className="flex h-9 max-w-md min-w-0 items-center gap-2 rounded-md border border-border pr-1 pl-2 transition-colors duration-(--dur-fast) hover:bg-fill-hover hover:duration-0"
            >
              <FileText className="size-4 shrink-0 text-faint-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate text-sm text-foreground">{f.name}</span>
              <span className="shrink-0 text-xs text-subtle-foreground tabular-nums">
                {f.sending ? 'Sending' : formatSize(f.size)}
              </span>
              <Hint label="Download">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="touch-face text-faint-foreground"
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
        description={
          local
            ? 'The file is deleted. This cannot be undone.'
            : 'The file is deleted for everyone. This cannot be undone.'
        }
        confirmLabel="Remove file"
        destructive
        onConfirm={async () => {
          if (!removing || !onRemove) return;
          try {
            await onRemove(removing);
            toast.success('File removed');
          } catch (error) {
            toast.error(errorText(error));
          }
        }}
      />
    </div>
  );
}
