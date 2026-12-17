import { useRef, useState } from 'react';
import { useAction, useConvex } from 'convex/react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Upload } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { errorText } from '@/lib/errors';
import { useAuth } from '@/auth';
import { conflictDocId, documentUrl, isConflict, parseImportedDocument, readableError, separateDraftId } from './document';
import { fileId, uploadDocumentAttachment } from './attachments';
import { alreadyImported, importHash, importWithImages, TOO_MUCH_TEXT, tooMuchText, type ImportedPage } from './importImages';

type PendingImport = ReturnType<typeof parseImportedDocument> & {
  sourceId: string;
  sourceHash: string;
  filename: string;
};
type LatestDocument = ImportedPage<Id<'docs'>> & { doc: Doc<'docs'>; markdown: string };

const versionsOf = (version: LatestDocument) => ({
  expectedRevision: version.revision,
  baseVersion: version.baseVersion,
});

type ImportTarget = { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'>; folderId?: Id<'folders'> };

/** How many pages of the library the lookup for an earlier import reads before it gives up: 2,000 pages. */
const LOOKUP_PAGES = 20;

/** An Import button that opens the file picker: for a page with room for one. Knowledge puts Import in its "⋯". */
export function ImportDocument({ disabled, compact = false, ...target }: ImportTarget & { disabled?: boolean; compact?: boolean }) {
  const importer = useImportDocument(target);
  return (
    <>
      <Button variant="ghost" size="sm" disabled={disabled || importer.busy} onClick={importer.open} aria-label="Import document">
        {compact && <Upload />}
        <span className={compact ? 'max-sm:sr-only' : undefined}>{importer.busy ? 'Importing' : 'Import'}</span>
      </Button>
      {importer.element}
    </>
  );
}

/**
 * Importing a Markdown or JSON file as a page: `open()` shows the file picker, and `element` (render it once) holds the
 * hidden file field and the dialog that asks before replacing a page imported from the same file.
 */
export function useImportDocument({ workspaceId, projectId, folderId }: ImportTarget) {
  const input = useRef<HTMLInputElement>(null);
  const importDocument = useAction(api.knowledge.importDocument);
  const exportPage = useAction(api.knowledge.exportPage);
  const backend = useConvex();
  const { getAccessToken } = useAuth();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingImport | null>(null);
  const [latest, setLatest] = useState<LatestDocument | null>(null);
  const [message, setMessage] = useState('');
  const [draft, setDraft] = useState<Id<'docs'> | null>(null);

  /**
   * The page imported from `sourceId` before, read from the library without writing anything, or undefined. An import
   * matches a source anywhere in the workspace, so the whole workspace is read, at most `LOOKUP_PAGES` pages of it:
   * past that the answer is 'unknown' (see importWithImages), and an archived page is not found, so the import
   * collides with it as any import does.
   */
  const findImported = async (sourceId: string): Promise<ImportedPage<Id<'docs'>> | undefined | 'unknown'> => {
    let cursor: string | null = null;
    for (let read = 0; read < LOOKUP_PAGES; read++) {
      const listed = (await backend.query(api.knowledge.page, {
        workspaceId,
        paginationOpts: { numItems: 100, cursor },
      })) as { page: { _id: Id<'docs'>; sourceId?: string }[]; isDone: boolean; continueCursor: string };
      const hit = listed.page.find((doc) => doc.sourceId === sourceId);
      if (hit) return await exportPage({ docId: hit._id });
      if (listed.isDone) return undefined;
      cursor = listed.continueCursor;
    }
    return 'unknown';
  };

  /** A page from this source that changed since: unless it is this very file, show it before replacing it. */
  const review = async (file: PendingImport, existingId: Id<'docs'>, saved?: Id<'docs'>) => {
    setPending(file);
    setLatest(null);
    setDraft(saved ?? null);
    try {
      const current = (await exportPage({ docId: existingId })) as LatestDocument;
      if (alreadyImported(current, file.sourceHash) && !saved) {
        setPending(null);
        toast.success('This source is already up to date');
        void navigate(documentUrl({ _id: existingId, workspaceId, projectId: current.doc.projectId ?? projectId }));
        return;
      }
      setLatest(current);
      setMessage(
        saved
          ? 'The existing document changed, so this file was also saved as a separate draft. Review the document before replacing it.'
          : 'The existing document changed. Review its latest content before replacing it.',
      );
    } catch (readError) {
      setMessage(errorText(readError));
    }
  };

  const submit = async (file: PendingImport, version?: LatestDocument, copy = false) => {
    setBusy(true);
    setMessage('');
    try {
      const { filename: _filename, ...content } = file;
      const place = {
        workspaceId,
        projectId,
        folderId,
        ...content,
        ...(copy ? { sourceId: `${file.sourceId}:copy:${crypto.randomUUID()}` } : {}),
      };
      const open = (docId: Id<'docs'>) => {
        void navigate(documentUrl({ _id: docId, workspaceId, projectId: version?.doc.projectId ?? projectId }));
      };
      const { markdown, sourceHash, ...rest } = place;
      const blocks = JSON.stringify(place.blocks ?? []);
      if (markdown === undefined && tooMuchText(blocks, blocks)) throw new Error(TOO_MUCH_TEXT);
      const done =
        markdown === undefined
          ? { result: await importDocument({ ...place, ...(version ? versionsOf(version) : {}) }), failed: undefined }
          : await importWithImages(
              {
                importDocument: (args) => importDocument({ ...rest, ...args }),
                upload: async (docId, image) =>
                  `atlas://file/${(await uploadDocumentAttachment(docId, image, getAccessToken)).storageId}`,
                read: async (id) => {
                  const stored = await backend.query(api.filesAccess.read, { storageId: id as Id<'_storage'> });
                  const response = stored && await fetch(new URL(stored.url, location.href));
                  if (!response?.ok) throw new Error('Could not check an uploaded image. Try again.');
                  return response.arrayBuffer();
                },
                detach: async (docId, address) => {
                  const storageId = fileId(address);
                  if (storageId) await backend.mutation(api.filesAccess.detach, { docId, storageId });
                },
                // A copy has a source of its own, which no page has yet.
                find: () => (copy ? Promise.resolve(undefined) : findImported(file.sourceId)),
              },
              { markdown, sourceHash },
              version && !copy ? { docId: version.doc._id, attachments: version.attachments, ...versionsOf(version) } : undefined,
            );
      if ('existing' in done) {
        await review(file, done.existing);
        return;
      }
      const { result, failed } = done;
      setPending(null);
      setLatest(null);
      const saved = separateDraftId(failed);
      if (saved) {
        // Someone changed the new page while its images went up: the core kept the finished file as a draft.
        toast.error('The page changed while its images were added, so the file with its images was saved as a separate draft.', {
          action: { label: 'Open the draft', onClick: () => open(saved) },
        });
      } else if (isConflict(failed)) {
        toast.error('The page changed while its images were added. Import the file again to add them.');
      } else if (failed) {
        // Importing the same file again finishes the page; a copy has a source of its own, so it cannot be.
        const next = copy ? 'Add them to the copy by hand.' : 'Import the file again to add them.';
        toast.error(`Some images could not be imported. ${readableError(failed, errorText)} ${next}`);
      } else toast.success(result.changed ? 'Document imported as a draft' : 'This source is already up to date');
      open(result.docId);
    } catch (error) {
      const existingId = conflictDocId(error);
      if (existingId) await review(file, existingId, separateDraftId(error));
      else {
        const text = readableError(error, errorText);
        if (pending) setMessage(text);
        else toast.error(text);
      }
    } finally {
      setBusy(false);
    }
  };

  const element = (
    <>
      <Input
        ref={input}
        type="file"
        accept=".md,.markdown,.txt,.json"
        className="hidden"
        tabIndex={-1}
        aria-label="Import Markdown or JSON"
        onChange={async (event) => {
          const selected = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!selected) return;
          // Markdown may carry its images inside it (Download Markdown does), so it may be larger.
          const limit = /\.(?:md|markdown)$/i.test(selected.name) ? 25 : 5;
          if (selected.size > limit * 1024 * 1024) {
            toast.error(`Choose a document smaller than ${limit} MB.`);
            return;
          }
          setBusy(true);
          try {
            const text = await selected.text();
            const content = parseImportedDocument(text, selected.name);
            const sourceHash = await importHash(text);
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
            setDraft(null);
          }
        }}
      >
        <DialogContent size="lg">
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
          {draft && (
            <Button
              variant="secondary"
              className="self-start"
              onClick={() => {
                setPending(null);
                setDraft(null);
                // The core keeps the draft in the import's project, or the existing page's when the import names none.
                void navigate(documentUrl({ _id: draft, workspaceId, projectId: projectId ?? latest?.doc.projectId }));
              }}
            >
              Open the separate draft
            </Button>
          )}
          {latest && (
            <div className="min-w-0 rounded-lg border p-3">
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
              variant="secondary"
              disabled={busy || !pending}
              onClick={() => pending && void submit(pending, undefined, true)}
            >
              Import as a new page
            </Button>
            <Button
              variant="primary"
              disabled={busy || !pending || !latest}
              onClick={() => pending && latest && void submit(pending, latest)}
            >
              Replace existing page
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
  return { open: () => input.current?.click(), busy, element };
}
