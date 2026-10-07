import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Archive, Copy, Download, MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import '@blocknote/shadcn/style.css';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { DocumentDetails } from '@/knowledge/DocumentDetails';
import { downloadFile } from '@/knowledge/templates';
import { templates } from '@/knowledge/templates';
import { documentUrl } from '@/knowledge/document';
import { Button } from '@/components/ui/button';
import { TitleField } from '@/components/TitleField';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetTrigger } from '@/components/ui/sheet';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const Editor = lazy(() => import('./DocEditor').then((m) => ({ default: m.DocEditor })));

export function DocPage() {
  const { docId } = useParams();
  return <DocumentPage key={docId} />;
}

function DocumentPage() {
  const { projectId, docId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId);
  const data = useQuery(api.docs.get, { docId: docId as Id<'docs'> });
  const backend = useConvex();
  // The editor asks for the page's content only once its code has loaded; ask now, in parallel.
  useEffect(() => {
    const prefetch = (backend as unknown as { prefetch?: (ref: unknown, args: unknown) => void }).prefetch?.bind(backend);
    prefetch?.(api.prosemirror.getSnapshot, { id: docId });
    prefetch?.(api.prosemirror.latestVersion, { id: docId });
  }, [backend, docId]);
  const parent = useQuery(api.docs.get, data?.doc.parentId ? { docId: data.doc.parentId } : 'skip');
  const update = useMutation(api.docs.update);
  const exportPage = useAction(api.knowledge.exportPage);
  const [busy, setBusy] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const isNew = useRef(!!params.get('new')); // read once: the flag is dropped from the URL below
  const [title, setTitle] = useState('');
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const back = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/docs`;

  useEffect(() => {
    if (data) setTitle(data.doc.title === 'Untitled' && isNew.current ? '' : data.doc.title);
  }, [data?.doc._id, data?.doc.title]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new doc opens with the caret in its title, once the doc has loaded.
  const loaded = !!data;
  useEffect(() => {
    if (!loaded || !params.get('new')) return;
    titleRef.current?.focus();
    setParams(
      (p) => {
        p.delete('new');
        return p;
      },
      { replace: true },
    );
  }, [params, setParams, loaded]);

  if (data === undefined) return <PageHeader title="Loading…" />;
  if (data === null)
    return (
      <>
        <PageHeader title="Not found" />
        <Empty
          title="Document unavailable"
          action={
            <Button variant="outline" render={<Link to={back} />}>
              Back to docs
            </Button>
          }
        >
          It may have been removed, or you may not have access.
        </Empty>
      </>
    );

  const { doc, canEdit } = data;
  if (doc.archived) {
    return (
      <>
        <PageHeader title={doc.title} />
        <Empty
          title="This doc is archived"
          action={
            <div className="flex gap-2">
              {canEdit && (
                <Button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await update({ docId: doc._id, archived: false });
                      toast.success('Document restored');
                    } catch (error) {
                      toast.error(errorText(error));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Restore document
                </Button>
              )}
              <Button variant="outline" render={<Link to={back} />}>
                Back to docs
              </Button>
            </div>
          }
        >
          It is out of the list, and nobody can edit it until it is restored.
        </Empty>
      </>
    );
  }
  const saveTitle = () => {
    const t = title.trim() || 'Untitled';
    if (t !== doc.title) void update({ docId: doc._id, title: t }).catch((e) => toast.error(errorText(e)));
  };
  const exportMarkdown = async (copy: boolean) => {
    setBusy(true);
    try {
      const exported = await exportPage({ docId: doc._id });
      if (copy) {
        await navigator.clipboard.writeText(exported.markdown);
        toast.success('Copied as Markdown');
      } else downloadFile(doc.title, `# ${doc.title}\n\n${exported.markdown}`, 'md');
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader
        back={{ to: back, label: 'Back to docs' }}
        crumbs={
          <Link to={back} className="flex items-center gap-1.5 hover:text-foreground">
            {entry && <span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />}
            {entry?.project.name ?? w.workspace.name}
          </Link>
        }
        title={
          <>
            <span className="hidden sm:inline">{doc.title}</span>
            <span className="sm:hidden">Knowledge</span>
          </>
        }
      >
        <span className="hidden text-xs text-muted-foreground sm:inline">
          Edited {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
        </span>
        <Sheet open={detailsOpen} onOpenChange={setDetailsOpen}>
          <SheetTrigger render={<Button size="sm" variant="ghost" className="max-sm:h-11" />}>Details</SheetTrigger>
          <SheetContent className="w-full! max-w-md! gap-0 overflow-y-auto max-sm:[&_[data-slot=sheet-close]]:size-11">
            <SheetHeader className="border-b px-5 py-4 pr-12">
              <SheetTitle>Document details</SheetTitle>
              <SheetDescription className="truncate">{doc.title}</SheetDescription>
            </SheetHeader>
            <div className="px-5 py-5">
              <DocumentDetails
                doc={doc}
                canEdit={canEdit}
                onRestored={() => setEditorGeneration((generation) => generation + 1)}
              />
            </div>
          </SheetContent>
        </Sheet>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="icon-sm" aria-label="Doc actions" className="max-sm:size-11" />}
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-52">
            <DropdownMenuGroup>
              <DropdownMenuLabel>Font</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={doc.font ?? 'default'}
                onValueChange={(font) => {
                  update({ docId: doc._id, font: font as 'default' | 'sans' | 'serif' }).catch((error) =>
                    toast.error(errorText(error)),
                  );
                }}
              >
                {(
                  [
                    ['default', 'Default', 'var(--font-display)'],
                    ['sans', 'Sans', 'var(--font-sans)'],
                    ['serif', 'Serif', "'Source Serif 4 Variable', Georgia, serif"],
                  ] as const
                ).map(([value, label, family]) => (
                  <DropdownMenuRadioItem key={value} value={value} disabled={!canEdit} style={{ fontFamily: family }}>
                    {label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={busy} onClick={() => void exportMarkdown(true)}>
              <Copy /> Copy as Markdown
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy} onClick={() => void exportMarkdown(false)}>
              <Download /> Download Markdown
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy} onClick={() => setJsonOpen(true)}>
              <Download /> Download JSON
            </DropdownMenuItem>
            {canEdit && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await update({ docId: doc._id, archived: true });
                      toast.success('Doc archived');
                      navigate(back);
                    } catch (error) {
                      toast.error(errorText(error));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <Archive /> Archive
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </PageHeader>
      <main
        data-doc-font={doc.font ?? 'default'}
        className="mx-auto w-full min-w-0 max-w-3xl flex-1 px-2 py-6 sm:px-6 sm:py-10"
      >
        {parent && (
          <Link
            to={documentUrl(parent.doc)}
            className="mb-3 hidden break-words px-[54px] text-xs text-muted-foreground hover:text-foreground sm:block"
          >
            {parent.doc.title}
          </Link>
        )}
        <label htmlFor="doc-title" className="sr-only">
          Title
        </label>
        <TitleField
          key={doc.font ?? 'default'}
          id="doc-title"
          ref={titleRef}
          value={title}
          readOnly={!canEdit}
          placeholder="Untitled"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={saveTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              saveTitle();
              document.querySelector<HTMLElement>('.bn-editor')?.focus();
            }
          }}
          className="mb-3 w-full bg-transparent px-3 font-(family-name:--doc-heading-font) text-[2rem] leading-[1.1] font-bold tracking-[-0.035em] outline-none placeholder:text-muted-foreground/50 sm:px-[54px] sm:text-[2.6rem] [[data-doc-font=serif]_&]:tracking-[-0.015em]"
        />
        <div className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-1 px-3 text-xs text-muted-foreground sm:px-[54px]">
          <span>{templates[doc.docType ?? 'note'].label}</span>
          <button
            type="button"
            className="rounded px-1 py-0.5 capitalize hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setDetailsOpen(true)}
            aria-label={`Review status: ${(doc.status ?? 'draft').replace(/_/g, ' ')}. Open document details`}
          >
            {(doc.status ?? 'draft').replace(/_/g, ' ')}
          </button>
          {doc.reviewDueAt !== undefined && <span>Review {new Date(doc.reviewDueAt).toLocaleDateString()}</span>}
        </div>
        <Suspense fallback={<p className="px-3 sm:px-[54px] text-sm text-muted-foreground">Opening…</p>}>
          <Editor
            key={`${doc._id}:${editorGeneration}`}
            docId={doc._id}
            workspaceId={doc.workspaceId}
            editable={canEdit}
          />
        </Suspense>
      </main>
      <Dialog
        open={jsonOpen}
        onOpenChange={(open) => {
          if (!busy) setJsonOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Download JSON</DialogTitle>
            <DialogDescription>
              Keep the document’s formatting, page links and details for import into Atlas.
            </DialogDescription>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Attachment links are included. Download the files separately from Details.
          </p>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setJsonOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const exported = await exportPage({ docId: doc._id });
                  downloadFile(doc.title, JSON.stringify(exported, null, 2), 'json');
                  setJsonOpen(false);
                } catch (error) {
                  toast.error(errorText(error));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Downloading…' : 'Download JSON'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
