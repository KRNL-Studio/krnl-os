import { useEffect, useRef, useState } from 'react';
import { useConvex, useMutation, useQuery } from 'convex/react';
import { Paperclip } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card } from '@/components/ui/card';
import { errorText } from '@/lib/errors';
import { openFile, savedMessage } from '@/lib/openFile';
import { readableError } from './document';
import { uploadDocumentAttachment, useDocumentAttachments } from './attachments';
import { ConfirmDialog } from '@/components/ConfirmDialog';

export function DocumentAttachments({ docId, canEdit }: { docId: Id<'docs'>; canEdit: boolean }) {
  const files = useQuery(api.filesAccess.list, { docId });
  const backend = useConvex();
  const [refreshed, setRefreshed] = useState<{ source: typeof files; value: typeof files }>();
  const currentFiles = refreshed && refreshed.source === files ? refreshed.value : files;
  const { getAccessToken } = useDocumentAttachments(docId);
  const input = useRef<HTMLInputElement>(null);
  const controller = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [notice, setNotice] = useState('');
  const [filename, setFilename] = useState('');
  const detach = useMutation(api.filesAccess.detach);
  const [removing, setRemoving] = useState<{ storageId: Id<'_storage'>; name: string } | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    let active = true;
    let sequence = 0;
    const uploaded = (event: Event) => {
      const detail = (event as CustomEvent<{ docId: string; homeId: string }>).detail;
      // Another home's upload, even of a page with the same id, is not this page's.
      if (detail?.docId !== docId || detail.homeId !== backend.homeId) return;
      const request = ++sequence;
      void backend
        .query(api.filesAccess.list, { docId })
        .then((value) => {
          if (active && request === sequence) setRefreshed({ source: files, value });
        })
        .catch(() => {
          if (active) setNotice('File uploaded. Reopen this page to refresh its attachment list.');
        });
    };
    window.addEventListener('atlas:attachment-uploaded', uploaded);
    return () => {
      active = false;
      window.removeEventListener('atlas:attachment-uploaded', uploaded);
    };
  }, [backend, docId, files]);
  return (
    <section aria-label="Attachments" className="min-w-0">
      <h3 className="mb-2 text-sm font-medium">Attachments{currentFiles?.length ? ` (${currentFiles.length})` : ''}</h3>
      <div>
        {currentFiles === undefined ? (
          <p className="text-xs text-muted-foreground">Loading attachments…</p>
        ) : currentFiles === null ? (
          <p className="text-xs text-muted-foreground">Attachments are unavailable.</p>
        ) : currentFiles.length ? (
          <Card variant="list" render={<ul />}>
            {currentFiles.map((file) => (
              <li key={file.storageId} className="flex min-w-0 flex-wrap items-center gap-2 px-3 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-sm break-words">{file.name}</span>
                  <span className="text-xs text-muted-foreground">
                    {file.size < 1024 * 1024
                      ? `${Math.ceil(file.size / 1024)} KB`
                      : `${(file.size / (1024 * 1024)).toFixed(1)} MB`}
                  </span>
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={async () => {
                    try {
                      const opened = await openFile(async () => {
                        const current = await backend.query(api.filesAccess.read, { storageId: file.storageId });
                        if (!current) throw new Error('This file is unavailable.');
                        return current.url;
                      });
                      if (opened.outcome === 'saved') setNotice(savedMessage(opened.name));
                      if (opened.outcome === 'blocked') {
                        setNotice(
                          'Your browser blocked the file window. Allow pop-ups for KRNL OS and open the file again.',
                        );
                      }
                    } catch (error) {
                      setNotice(readableError(error, errorText));
                    }
                  }}
                >
                  Open file
                </Button>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setRemoving({ storageId: file.storageId, name: file.name })}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </Card>
        ) : (
          <p className="text-xs text-muted-foreground">No attachments yet.</p>
        )}
        {canEdit && currentFiles !== null && (
          <>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => input.current?.click()}>
                <Paperclip />
                Attach file
              </Button>
              {busy && (
                <Button size="sm" variant="ghost" onClick={() => controller.current?.abort()}>
                  Cancel upload
                </Button>
              )}
              <span className="text-xs text-muted-foreground">Up to 100 MB per file.</span>
            </div>
            <Input
              ref={input}
              type="file"
              tabIndex={-1}
              className="hidden"
              aria-label="Attach a file to this document"
              onChange={async (event) => {
                const selected = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (!selected) return;
                setBusy(true);
                setProgress(0);
                setFilename(selected.name);
                setNotice('');
                const current = new AbortController();
                controller.current = current;
                try {
                  await uploadDocumentAttachment(docId, selected, getAccessToken, {
                    signal: current.signal,
                    onProgress: setProgress,
                  });
                  toast.success('File attached');
                } catch (error) {
                  if (error instanceof DOMException && error.name === 'AbortError') setNotice('Upload cancelled.');
                  else setNotice(readableError(error, errorText));
                } finally {
                  setBusy(false);
                  controller.current = null;
                }
              }}
            />
          </>
        )}
        {busy && (
          <div className="mt-2" role="status">
            <p className="break-words text-xs">
              Uploading {filename} ({progress}%)
            </p>
            <progress
              className="mt-1 h-1.5 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
              value={progress}
              max={100}
              aria-label={`Uploading ${filename}`}
            />
          </div>
        )}
        {notice && (
          <p role="alert" className="mt-2 text-base text-destructive">
            {notice}
          </p>
        )}
      </div>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing?.name ?? 'this file'}?`}
        description="It leaves this page. The file is deleted unless an older version of this page, or another page, still shows it."
        confirmLabel="Remove file"
        destructive
        onConfirm={async () => {
          if (!removing) return;
          await detach({ docId, storageId: removing.storageId });
          toast.success('File removed');
        }}
      />
    </section>
  );
}
