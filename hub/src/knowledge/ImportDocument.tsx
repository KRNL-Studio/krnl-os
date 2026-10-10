import { useRef, useState } from 'react';
import { useAction } from 'convex/react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Upload } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { errorText } from '@/lib/errors';
import { conflictDocId, documentUrl, parseImportedDocument, readableError } from './document';

type PendingImport = ReturnType<typeof parseImportedDocument> & {
  sourceId: string;
  sourceHash: string;
  filename: string;
};
type LatestDocument = { doc: Doc<'docs'>; revision: number; baseVersion: number; markdown: string };

export function ImportDocument({
  workspaceId,
  projectId,
  folderId,
  disabled,
  compact = false,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  folderId?: Id<'folders'>;
  disabled?: boolean;
  compact?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const importDocument = useAction(api.knowledge.importDocument);
  const exportPage = useAction(api.knowledge.exportPage);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingImport | null>(null);
  const [latest, setLatest] = useState<LatestDocument | null>(null);
  const [message, setMessage] = useState('');

  const submit = async (file: PendingImport, version?: LatestDocument, copy = false) => {
    setBusy(true);
    setMessage('');
    try {
      const { filename: _filename, ...content } = file;
      const result = await importDocument({
        workspaceId,
        projectId,
        folderId,
        ...content,
        ...(copy ? { sourceId: `${file.sourceId}:copy:${crypto.randomUUID()}` } : {}),
        ...(version ? { expectedRevision: version.revision, baseVersion: version.baseVersion } : {}),
      });
      toast.success(result.changed ? 'Document imported as a draft' : 'This source is already up to date');
      setPending(null);
      navigate(documentUrl({ _id: result.docId, workspaceId, projectId: version?.doc.projectId ?? projectId }));
    } catch (error) {
      const existingId = conflictDocId(error);
      if (existingId) {
        setPending(file);
        setLatest(null);
        try {
          const current = (await exportPage({ docId: existingId })) as LatestDocument;
          setLatest(current);
          setMessage('The existing document changed. Review its latest content before replacing it.');
        } catch (readError) {
          setMessage(errorText(readError));
        }
      } else {
        const text = readableError(error, errorText);
        if (pending) setMessage(text);
        else toast.error(text);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        disabled={disabled || busy}
        onClick={() => input.current?.click()}
        aria-label="Import document"
      >
        {compact && <Upload />}
        <span className={compact ? 'max-sm:sr-only' : undefined}>{busy ? 'Importing…' : 'Import'}</span>
      </Button>
      <input
        ref={input}
        type="file"
        accept=".md,.markdown,.txt,.json"
        className="hidden"
        aria-label="Import Markdown or JSON"
        onChange={async (event) => {
          const selected = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!selected) return;
          if (selected.size > 5 * 1024 * 1024) {
            toast.error('Choose a document smaller than 5 MB.');
            return;
          }
          setBusy(true);
          try {
            const text = await selected.text();
            const content = parseImportedDocument(text, selected.name);
            const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
            const sourceHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(
              '',
            );
            await submit({
              ...content,
              filename: selected.name,
              sourceId: `file:${projectId ?? 'workspace'}:${selected.name}`,
              sourceHash,
            });
          } catch (error) {
            toast.error(readableError(error, errorText));
            setBusy(false);
          }
        }}
      />
      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !busy) {
            setPending(null);
            setLatest(null);
            setMessage('');
          }
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Review the existing document</DialogTitle>
            <DialogDescription>
              {pending?.filename} was imported before. Replacing it creates a revision and resets its review status to
              draft.
            </DialogDescription>
          </DialogHeader>
          {message && (
            <p role="status" className="text-base">
              {message}
            </p>
          )}
          {latest && (
            <div className="min-w-0 rounded border p-3">
              <p className="font-medium break-words">{latest.doc.title}</p>
              <p className="mt-1 text-xs text-muted-foreground">Current revision {latest.revision}</p>
              <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap break-words font-sans text-base">
                {latest.markdown || 'No text preview is available for this document.'}
              </pre>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            Formatting is kept when importing JSON. Linked attachments must be uploaded separately.
          </p>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => setPending(null)}>
              Cancel
            </Button>
            <Button
              variant="outline"
              disabled={busy || !pending}
              onClick={() => pending && void submit(pending, undefined, true)}
            >
              Import as a new page
            </Button>
            <Button
              disabled={busy || !pending || !latest}
              onClick={() => pending && latest && void submit(pending, latest)}
            >
              {busy ? 'Importing…' : 'Replace existing page'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
