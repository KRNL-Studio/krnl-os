import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  Archive,
  Copy,
  Download,
  History,
  ListTree,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Send,
  Settings2,
  Trash2,
} from 'lucide-react';
import { formatDistanceToNowStrict } from 'date-fns';
import { toast } from 'sonner';
import '@blocknote/shadcn/style.css';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { DocumentDetails } from '@/knowledge/DocumentDetails';
import { downloadFile } from '@/knowledge/templates';

import { Button } from '@/components/ui/button';
import { TitleField } from '@/components/TitleField';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { mayDeleteForever } from '@/lib/deleteForever';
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
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { errorText } from '@/lib/errors';
import type { Crumb } from '@/components/ui/breadcrumb';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { DocProperties, type DocOwner } from './DocProperties';
import { acknowledgeTitle, normalizeTitle, serverTitleChange, TITLE_SAVE_MS } from './saveState';
import { DocContextRail, DocToc, type RailTab } from './DocContextRail';
import type { DocEditorHandle, OutlineItem } from './DocEditor';
import { composing } from '@/lib/keys';
import { PanelBoundary } from '@/shell/PanelBoundary';

const Editor = lazy(() => import('./DocEditor').then((m) => ({ default: m.DocEditor })));

const PANEL_KEY = 'atlas.docPanel';
/** The page panel's last state on this device. Storage can be blocked, so every access is guarded. */
function readPanel() {
  try {
    return globalThis.localStorage?.getItem(PANEL_KEY) === 'open';
  } catch {
    return false;
  }
}
function writePanel(open: boolean) {
  try {
    globalThis.localStorage?.setItem(PANEL_KEY, open ? 'open' : 'closed');
  } catch {
    /* Private windows and blocked storage: the panel just starts closed next time. */
  }
}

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
    const prefetch = (backend as unknown as { prefetch?: (ref: unknown, args: unknown) => void }).prefetch?.bind(
      backend,
    );
    prefetch?.(api.prosemirror.getSnapshot, { id: docId });
    prefetch?.(api.prosemirror.latestVersion, { id: docId });
  }, [backend, docId]);
  const parent = useQuery(api.docs.get, data?.doc.parentId ? { docId: data.doc.parentId } : 'skip');
  const grandparent = useQuery(api.docs.get, parent?.doc.parentId ? { docId: parent.doc.parentId } : 'skip');
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  // An archived agent is not in members:list, but a page it wrote still names it.
  const archivedNames = useQuery(api.agents.archivedNames, { workspaceId: w.workspace._id });
  const update = useMutation(api.docs.update);
  const metadata = useMutation(api.knowledge.updateMetadata);
  const exportPage = useAction(api.knowledge.exportPage);
  const mobile = useIsMobile();
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveError, setArchiveError] = useState('');
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [panelOpen, setPanelOpen] = useState(readPanel);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [railTab, setRailTab] = useState<RailTab>('outline');
  const editorHandle = useRef<DocEditorHandle | null>(null);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const isNew = useRef(!!params.get('new')); // read once: the flag is dropped from the URL below
  // A mention in the inbox opens the page at its block (KOB-60), once the editor is there.
  const openAt = useRef(params.get('block'));
  const setHandle = useCallback((handle: DocEditorHandle | null) => {
    editorHandle.current = handle;
    if (!handle || !openAt.current) return;
    handle.jump(openAt.current);
    openAt.current = null;
  }, []);
  const back = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/docs`;

  // The title. What the field shows is the local draft; `known` is the last title the server
  // gave us. A change from elsewhere replaces the draft only while the draft is clean.
  const [title, setTitle] = useState('');
  const titleValue = useRef('');
  const known = useRef<string | undefined>(undefined);
  const [remoteTitle, setRemoteTitle] = useState<string | null>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const setTitleText = (value: string) => {
    titleValue.current = value;
    setTitle(value);
  };
  const approvalWarned = useRef(false);
  // Titles sent that the server has not shown back yet. Saving while the reader types means an
  // earlier save can come back after later typing; it is ours, not someone else's rename.
  const sentTitles = useRef<string[]>([]);
  const titleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const saveTitle = useCallback(
    (closing = false) => {
      clearTimeout(titleTimer.current);
      if (known.current === undefined) return;
      const next = normalizeTitle(titleValue.current);
      const sent = sentTitles.current;
      if (next === (sent.length ? sent[sent.length - 1] : known.current)) return;
      sent.push(next);
      // A closing page cannot wait for the answer: `keepalive` lets the request outlive it.
      void backend
        .mutation(
          api.docs.update,
          { docId: docId as Id<'docs'>, title: next },
          closing ? { keepalive: true } : undefined,
        )
        .catch((e: unknown) => {
          sentTitles.current.splice(sentTitles.current.indexOf(next), 1);
          toast.error(errorText(e));
        });
    },
    [backend, docId],
  );
  // Typing waits for the timer; it is saved at once when the tab closes or the reader leaves the page.
  useEffect(() => {
    const closing = () => saveTitle(true);
    window.addEventListener('pagehide', closing);
    return () => {
      window.removeEventListener('pagehide', closing);
      saveTitle();
    };
  }, [saveTitle]);
  const serverTitle = data?.doc.title;
  useEffect(() => {
    if (serverTitle === undefined) return;
    const previous = known.current;
    known.current = serverTitle;
    if (previous === undefined) {
      setTitleText(serverTitle === 'Untitled' && isNew.current ? '' : serverTitle);
      return;
    }
    const inFlight = acknowledgeTitle(sentTitles.current, serverTitle);
    if (inFlight) {
      sentTitles.current = inFlight;
      if (normalizeTitle(titleValue.current) === normalizeTitle(serverTitle)) setRemoteTitle(null);
      return;
    }
    switch (serverTitleChange(titleValue.current, previous, serverTitle)) {
      case 'same':
        return;
      case 'echo':
        setRemoteTitle(null);
        return;
      case 'take':
        setTitleText(serverTitle);
        setRemoteTitle(null);
        return;
      case 'offer':
        // Nothing saves over their title until the reader types again or leaves the field.
        clearTimeout(titleTimer.current);
        setRemoteTitle(serverTitle);
    }
  }, [serverTitle]);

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
            <div className="flex flex-wrap justify-center gap-2">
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
              {canEdit && !doc.databaseRowId && !doc.databaseTemplateId && mayDeleteForever(w, doc.createdBy) && (
                <Button variant="outline" className="text-destructive" onClick={() => setDeleteOpen(true)}>
                  <Trash2 /> Delete forever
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
        <DeleteForeverDialog
          target={{ kind: 'doc', id: doc._id }}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onDeleted={() => navigate(back)}
        />
      </>
    );
  }
  // Any edit to the body makes an approved page a draft again (a rename does not), so say so
  // once, as the reader first puts the caret in it.
  const warnBeforeEdit = () => {
    if (approvalWarned.current || !canEdit || doc.status !== 'approved') return;
    approvalWarned.current = true;
    toast('Editing makes this page a draft again until someone approves it.', { duration: 10_000 });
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
  // Archiving waits for the editor to acknowledge every local edit, so none is lost with the page.
  const archive = async () => {
    setBusy(true);
    setArchiveError('');
    try {
      await editorHandle.current?.flush();
      await update({ docId: doc._id, archived: true });
      toast.success('Page archived');
      navigate(back);
    } catch (error) {
      setArchiveError(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  // Review is requested by moving a draft to in review. The details version stops a stale save.
  const requestReview = async () => {
    setBusy(true);
    try {
      await metadata({
        docId: doc._id,
        status: 'in_review',
        expectedRevision: doc.revision ?? 0,
        expectedMetadataVersion: doc.metadataVersion ?? 0,
      });
      toast.success('Review requested');
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  // The phone's bottom bar opens the page panel on a given tab.
  const openRail = (tab: RailTab) => {
    setRailTab(tab);
    setSheetOpen(true);
  };
  const togglePanel = () => {
    if (mobile) {
      setSheetOpen((open) => !open);
      return;
    }
    const next = !panelOpen;
    setPanelOpen(next);
    writePanel(next);
  };
  const jump = (blockId: string) => editorHandle.current?.jump(blockId);
  const restored = () => setEditorGeneration((generation) => generation + 1);

  // Project › Knowledge › Folder › Parent › Page. A nested page's folder is its top page's.
  const folderId = doc.folderId ?? parent?.doc.folderId ?? grandparent?.doc.folderId;
  const folder = folderId ? w.folders.find((f) => f._id === folderId) : undefined;
  const whoIs = (id?: string): DocOwner | undefined => {
    const row = members?.find((m) => m.member._id === id);
    if (row) return { name: row.member.name, agent: row.member.kind === 'agent', avatarUrl: row.avatarUrl };
    const archived = archivedNames?.find((a) => a.id === id);
    return archived && { name: archived.name, agent: true };
  };
  const owner = whoIs(doc.createdBy);
  const editorName = whoIs(doc.updatedBy)?.name;
  // The title is the heading below the crumb, so the trail stops at the folder. On a phone the
  // trail shows only the folder, with a back arrow to Knowledge.
  const trail: Crumb[] = [
    homeCrumb(w, entry?.project._id),
    { label: 'Knowledge', to: back },
    ...(folder ? [{ label: folder.name, to: back }] : []),
  ];
  const panel = (
    <PanelBoundary label="side panel">
      <DocContextRail
        doc={doc}
        canEdit={canEdit}
        outline={outline}
        tab={railTab}
        onTabChange={setRailTab}
        onJump={jump}
        onRestored={restored}
        onClose={mobile ? () => setSheetOpen(false) : togglePanel}
      />
    </PanelBoundary>
  );
  const requestable = canEdit && (doc.status ?? 'draft') === 'draft';

  return (
    <div className="flex min-h-full flex-col">
      <PageHeader headless trail={trail}>
        <span className="hidden min-w-0 truncate text-xs text-muted-foreground md:inline">
          Edited {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
          {editorName ? ` by ${editorName}` : ''}
        </span>
        {requestable && (
          <Button size="sm" className="hidden sm:inline-flex" disabled={busy} onClick={() => void requestReview()}>
            <Send />
            Request review
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          aria-pressed={mobile ? sheetOpen : panelOpen}
          onClick={togglePanel}
          className="max-sm:h-11"
        >
          <PanelRight />
          <span className="max-sm:sr-only">Panel</span>
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Page settings"
          onClick={() => setSettingsOpen(true)}
          className="max-sm:size-11"
        >
          <Settings2 />
        </Button>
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
            {requestable && (
              <>
                <DropdownMenuItem className="sm:hidden" disabled={busy} onClick={() => void requestReview()}>
                  <Send /> Request review
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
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
                  onClick={() => {
                    setArchiveError('');
                    setArchiveOpen(true);
                  }}
                >
                  <Archive /> Archive page
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </PageHeader>
      <div className="flex min-w-0 flex-1 items-start">
        <div data-doc-font={doc.font ?? 'default'} className="min-w-0 flex-1 pt-6 pb-24 sm:pt-12">
          <article className="mx-auto w-full max-w-[828px] min-w-0">
            <h1 className="sr-only">{title || 'Untitled'}</h1>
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
              onChange={(e) => {
                setTitleText(e.target.value);
                clearTimeout(titleTimer.current);
                titleTimer.current = setTimeout(() => saveTitle(), TITLE_SAVE_MS);
              }}
              onBlur={() => saveTitle()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !composing(e)) {
                  e.preventDefault();
                  saveTitle();
                  document.querySelector<HTMLElement>('.bn-editor')?.focus();
                }
              }}
              className="w-full bg-transparent px-3 font-(family-name:--doc-heading-font) max-sm:text-2xl! leading-[1.08] font-bold tracking-[-0.03em] placeholder:text-muted-foreground sm:px-[54px] sm:text-2xl [[data-doc-font=serif]_&]:tracking-[-0.015em]"
            />
            {remoteTitle !== null && (
              <div
                role="status"
                className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2 text-sm sm:mx-[54px]"
              >
                <span className="min-w-0 flex-1 break-words">
                  The title was changed to “{remoteTitle}” by someone else.
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setTitleText(remoteTitle);
                    setRemoteTitle(null);
                  }}
                >
                  Use new title
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setRemoteTitle(null)}>
                  Keep mine
                </Button>
              </div>
            )}
            <div className="mt-4 px-3 sm:px-[54px]">
              <DocProperties doc={doc} canEdit={canEdit} owner={owner} onSettings={() => setSettingsOpen(true)} />
            </div>
            <div className="mt-6" onFocusCapture={warnBeforeEdit}>
              <Suspense fallback={<p className="px-3 text-base text-muted-foreground sm:px-[54px]">Opening…</p>}>
                <Editor
                  key={`${doc._id}:${editorGeneration}`}
                  docId={doc._id}
                  workspaceId={doc.workspaceId}
                  projectId={doc.projectId ?? null}
                  editable={canEdit}
                  onReady={setHandle}
                  onOutline={setOutline}
                />
              </Suspense>
            </div>
          </article>
        </div>
        {!panelOpen && <DocToc items={outline} onJump={jump} />}
        {!mobile && panelOpen && (
          <aside
            aria-label="Page panel"
            className="sticky top-12 flex h-[calc(100dvh-3rem)] w-[340px] shrink-0 flex-col border-l bg-background"
          >
            {panel}
          </aside>
        )}
      </div>
      {mobile && (
        <nav
          aria-label="Page tools"
          className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-around gap-1 border-t bg-background/95 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur sm:hidden"
        >
          <Button variant="ghost" className="h-11 flex-col gap-0.5 px-3 text-xs" onClick={() => openRail('outline')}>
            <ListTree />
            Contents
          </Button>
          <Button variant="ghost" className="h-11 flex-col gap-0.5 px-3 text-xs" onClick={() => openRail('revisions')}>
            <History />
            Revisions
          </Button>
          {canEdit && (
            <Button className="h-11 rounded-full px-5" onClick={() => editorHandle.current?.focus()}>
              <Pencil />
              Edit
            </Button>
          )}
        </nav>
      )}
      {mobile && (
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          {/* The panel has its own close button beside its tabs. */}
          <SheetContent side="bottom" showCloseButton={false} className="h-[85dvh] gap-0 p-0">
            <SheetHeader className="sr-only">
              <SheetTitle>Page panel</SheetTitle>
              <SheetDescription>Outline, backlinks, activity and revisions</SheetDescription>
            </SheetHeader>
            <div className="min-h-0 flex-1">{panel}</div>
          </SheetContent>
        </Sheet>
      )}
      <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
        <SheetContent className="w-full! max-w-md! gap-0 overflow-y-auto max-sm:[&_[data-slot=sheet-close]]:size-11">
          <SheetHeader className="border-b px-5 py-4 pr-12">
            <SheetTitle>Page settings</SheetTitle>
            <SheetDescription className="truncate">{doc.title}</SheetDescription>
          </SheetHeader>
          <div className="px-5 py-5">
            <DocumentDetails doc={doc} canEdit={canEdit} />
          </div>
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={archiveOpen}
        onOpenChange={(open) => {
          if (!busy) setArchiveOpen(open);
        }}
      >
        <AlertDialogContent aria-busy={busy || undefined}>
          <AlertDialogHeader>
            <AlertDialogTitle>Archive “{normalizeTitle(doc.title)}”?</AlertDialogTitle>
            <AlertDialogDescription>
              It leaves the list with its subpages, and nobody can edit them until it is restored. Restoring it brings
              its subpages back. Its history is kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {archiveError && (
            <p role="alert" className="text-sm text-destructive">
              {archiveError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy} />
            <Button variant="destructive" disabled={busy} onClick={() => void archive()}>
              {busy ? 'Archiving…' : 'Archive page'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
              Keep the document’s formatting, page links and details for import into KRNL OS.
            </DialogDescription>
          </DialogHeader>
          <p className="text-base text-muted-foreground">
            Attachment links are included. Download the files separately from the page settings.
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
