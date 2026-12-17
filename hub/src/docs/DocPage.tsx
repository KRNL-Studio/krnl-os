import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { DocEditor as Editor } from '@/lib/lazyPages';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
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
import './blocknote.css';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { DocumentDetails } from '@/knowledge/DocumentDetails';
import { downloadFile } from '@/knowledge/templates';
import { fullTime } from '@/knowledge/time';
import { documentUrl, markdownHeading } from '@/knowledge/document';

import { Button } from '@/components/ui/button';
import { Empty } from '@/components/ui/empty';
import { PageSkeleton, Skeleton } from '@/components/ui/skeleton';
import { TitleField } from '@/components/TitleField';
import { DeleteForeverDialog } from '@/components/DeleteForeverDialog';
import { mayDeleteForever } from '@/lib/deleteForever';
import { looksLikeId } from '@/lib/ids';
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
import { PageHeader } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { errorText } from '@/lib/errors';
import type { Crumb } from '@/components/ui/breadcrumb';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { DocProperties, type DocOwner } from './DocProperties';
import { useTagEditor } from './useTagEditor';
import { acknowledgeTitle, blurSavesTitle, normalizeTitle, serverTitleChange, TITLE_SAVE_MS } from './saveState';
import { DocContextRail, DocToc, type RailTab } from './DocContextRail';
import type { DocEditorHandle, OutlineItem } from './DocEditor';
import { useReadableExport } from './useReadableExport';
import { composing } from '@/lib/keys';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { Hint } from '@/components/Hint';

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
  // A link with an id of the wrong shape is Not found at once, with no call (spec 3.18).
  const wellFormed = looksLikeId(docId);
  const data = useQuery(api.docs.get, wellFormed ? { docId: docId as Id<'docs'> } : 'skip');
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
  // Markdown for a person (F13): tables, images inside the file, links without this computer's address.
  const readableExport = useReadableExport(exportPage);
  const mobile = useIsMobile();
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const tagEditor = useTagEditor();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [panelOpen, setPanelOpen] = useState(readPanel);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [railTab, setRailTab] = useState<RailTab>('outline');
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const startWhenReady = useRef(false);
  const editorHandle = useRef<DocEditorHandle | null>(null);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const isNew = useRef(!!params.get('new')); // read once: the flag is dropped from the URL below
  // A mention in the inbox opens the page at its block (KOB-60), once the editor is there.
  const openAt = useRef(params.get('block'));
  const setHandle = useCallback((handle: DocEditorHandle | null) => {
    editorHandle.current = handle;
    if (!handle) return;
    if (startWhenReady.current) {
      startWhenReady.current = false;
      if (document.activeElement === titleRef.current) handle.startBody();
    }
    if (!openAt.current) return;
    handle.jump(openAt.current);
    openAt.current = null;
  }, []);
  const back = `/w/${w.workspace._id}${entry ? `/p/${entry.project._id}` : ''}/docs`;
  const pageLink = (target: { _id: string; workspaceId: string; projectId?: string }) =>
    target.projectId && !w.projects.some((p) => p.project._id === target.projectId)
      ? `/w/${target.workspaceId}/docs/${target._id}`
      : documentUrl(target);

  // The title. What the field shows is the local draft; `known` is the last title the server
  // gave us. A change from elsewhere replaces the draft only while the draft is clean.
  const [title, setTitle] = useState('');
  const titleValue = useRef('');
  const known = useRef<string | undefined>(undefined);
  const [remoteTitle, setRemoteTitle] = useState<string | null>(null);
  const setTitleText = (value: string) => {
    titleValue.current = value;
    setTitle(value);
  };
  const approvalWarned = useRef(false);
  // Titles sent that the server has not shown back yet. Saving while the reader types means an
  // earlier save can come back after later typing; it is ours, not someone else's rename.
  const sentTitles = useRef<string[]>([]);
  const savingTitle = useRef<Promise<boolean> | null>(null);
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
      const saving = backend
        .mutation(
          api.docs.update,
          { docId: docId as Id<'docs'>, title: next },
          closing ? { keepalive: true } : undefined,
        )
        .then(() => true)
        .catch((e: unknown) => {
          const index = sentTitles.current.indexOf(next);
          if (index >= 0) sentTitles.current.splice(index, 1);
          toast.error(errorText(e));
          return false;
        })
        .finally(() => {
          if (savingTitle.current === saving) savingTitle.current = null;
        });
      savingTitle.current = saving;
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

  const knowledge: Crumb[] = [homeCrumb(w, entry?.project._id), { label: 'Knowledge', to: back }];
  if (!wellFormed || data === null)
    return <NotFound kind="record" noun="page" parent={knowledge} back={{ label: 'Go to Knowledge', href: back }} />;
  if (data === undefined) return <DocLoading trail={knowledge} />;

  const { doc, canEdit } = data;
  if (doc.archived) {
    const restore = async () => {
      setBusy(true);
      try {
        await update({ docId: doc._id, archived: false });
        toast.success('Page restored');
      } catch (error) {
        toast.error(errorText(error));
      } finally {
        setBusy(false);
      }
    };
    const deletable = canEdit && !doc.databaseRowId && !doc.databaseTemplateId && mayDeleteForever(w, doc.createdBy);
    return (
      <>
        <PageHeader
          trail={[...knowledge, { label: normalizeTitle(doc.title) }]}
          actions={
            deletable && (
              <DropdownMenu>
                <Hint label="Page actions">
                  <DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon-sm" aria-label="Page actions" className="max-sm:size-11" />
                    }
                  >
                    <MoreHorizontal />
                  </DropdownMenuTrigger>
                </Hint>
                <DropdownMenuContent align="end" width="sm">
                  <DropdownMenuItem variant="destructive" onClick={() => setDeleteOpen(true)}>
                    <Trash2 /> Delete forever
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )
          }
        />
        <div className="relative flex-1">
          <Empty
            line={canEdit && tagEditor.original
              ? 'This page is archived. Restore it to finish editing tags'
              : 'This page is archived'}
            action={
              canEdit ? { label: 'Restore', onClick: () => void restore() } : { label: 'Go to Knowledge', href: back }
            }
          />
        </div>
        <DeleteForeverDialog
          target={{ kind: 'doc', id: doc._id }}
          archived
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
      if (!copy) {
        if (remoteTitle !== null) {
          toast.error('Choose which title to keep before downloading.');
          return;
        }
        saveTitle();
      }
      const [saved] = await Promise.all([copy ? null : savingTitle.current, editorHandle.current?.flush()]);
      if (saved === false) return;
      const exported = await readableExport({ docId: doc._id, images: !copy });
      const name = normalizeTitle(exported.doc.title);
      if (copy) {
        await navigator.clipboard.writeText(exported.markdown);
        toast.success('Copied as Markdown');
      } else downloadFile(name, `${markdownHeading(name)}\n\n${exported.markdown}`, 'md');
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const exportJson = async () => {
    setBusy(true);
    try {
      const exported = await exportPage({ docId: doc._id });
      downloadFile(doc.title, JSON.stringify(exported, null, 2), 'json');
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  // Archiving waits for the editor to acknowledge every local edit, so none is lost with the page. It asks nothing
  // first: the toast offers Undo for 8 seconds (spec 3.9), and restoring brings its subpages back too.
  const archive = async () => {
    setBusy(true);
    try {
      await editorHandle.current?.flush();
      await update({ docId: doc._id, archived: true });
      const id = doc._id;
      const url = pageLink(doc);
      toast.success('Page archived', {
        duration: 8000,
        action: {
          label: 'Undo',
          onClick: () => {
            update({ docId: id, archived: false })
              .then(() => navigate(url))
              .catch((e: unknown) => toast.error(errorText(e)));
          },
        },
      });
      navigate(back);
    } catch (error) {
      toast.error(errorText(error));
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
  // The trail's last crumb is the page's name (spec 3.3); the big title below is where it is edited.
  const trail: Crumb[] = [
    ...knowledge,
    ...(folder ? [{ label: folder.name, to: `/w/${w.workspace._id}/p/${folder.projectId}/f/${folder._id}` }] : []),
    ...(parent?.doc ? [{ label: normalizeTitle(parent.doc.title), to: pageLink(parent.doc) }] : []),
    { label: normalizeTitle(title || doc.title) },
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
      <PageHeader
        headless
        trail={trail}
        actions={
          <>
            {/* Last edited, short, in text-3; who and when exactly are in the Hint (spec 7, Doc page). */}
            <Hint label={`${editorName ? `Edited by ${editorName}, ` : ''}${fullTime(doc.updatedAt)}`}>
              <span className="hidden min-w-0 truncate text-xs text-subtle-foreground tabular-nums md:inline">
                Edited {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
              </span>
            </Hint>
            {requestable && (
              <Button
                variant="ghost"
                size="sm"
                className="hidden sm:inline-flex"
                disabled={busy}
                onClick={() => void requestReview()}
              >
                <Send />
                Request review
              </Button>
            )}
            <Hint label={(mobile ? sheetOpen : panelOpen) ? 'Hide panel' : 'Show panel'}>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Panel"
                aria-pressed={mobile ? sheetOpen : panelOpen}
                onClick={togglePanel}
                className="aria-pressed:bg-fill-selected aria-pressed:text-foreground max-sm:size-11"
              >
                <PanelRight />
              </Button>
            </Hint>
            <DropdownMenu>
              <Hint label="Page actions">
                <DropdownMenuTrigger
                  render={
                    <Button variant="ghost" size="icon-sm" aria-label="Page actions" className="max-sm:size-11" />
                  }
                >
                  <MoreHorizontal />
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent align="end" width="md">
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
                      <DropdownMenuRadioItem
                        key={value}
                        value={value}
                        disabled={!canEdit}
                        style={{ fontFamily: family }}
                      >
                        {label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                {requestable && (
                  <DropdownMenuItem className="sm:hidden" disabled={busy} onClick={() => void requestReview()}>
                    <Send /> Request review
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => setSettingsOpen(true)}>
                  <Settings2 /> Page settings
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={busy} onClick={() => void exportMarkdown(true)}>
                  <Copy /> Copy as Markdown
                </DropdownMenuItem>
                <DropdownMenuItem disabled={busy} onClick={() => void exportMarkdown(false)}>
                  <Download /> Download Markdown
                </DropdownMenuItem>
                <DropdownMenuItem disabled={busy} onClick={() => void exportJson()}>
                  <Download /> Download JSON
                </DropdownMenuItem>
                {canEdit && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={busy} onClick={() => void archive()}>
                      <Archive /> Archive page
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      />
      <div className="flex min-w-0 flex-1 items-start">
        <div data-doc-font={doc.font ?? 'default'} className="min-w-0 flex-1 pt-6 pb-24 sm:pt-12 max-sm:pb-32">
          {/* The read column's 672 of text and BlockNote's 54 px gutter each side, where its drag handles sit (spec 2.7). */}
          <article className="mx-auto w-full max-w-195 min-w-0">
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
              onBlur={(e) => {
                startWhenReady.current = false;
                if (blurSavesTitle(e.relatedTarget)) saveTitle();
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !composing(e)) {
                  e.preventDefault();
                  saveTitle();
                  if (editorHandle.current) editorHandle.current.startBody();
                  else startWhenReady.current = true;
                }
              }}
              className="type-display w-full bg-transparent px-4 leading-tight max-sm:text-2xl! font-(family-name:--doc-heading-font) placeholder:text-faint-foreground sm:px-[54px]"
            />
            {remoteTitle !== null && (
              <div
                role="status"
                className="mx-4 mt-2 flex flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm sm:mx-[54px]"
              >
                <span className="min-w-0 flex-1 break-words">Someone else renamed it “{remoteTitle}”</span>
                <Button
                  size="sm"
                  variant="secondary"
                  data-take-title=""
                  onClick={() => {
                    setTitleText(remoteTitle);
                    setRemoteTitle(null);
                    // Puts their title back if a browser saved the reader's on the way here (Safari gives no relatedTarget).
                    saveTitle();
                  }}
                >
                  Use new title
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setRemoteTitle(null);
                    saveTitle();
                  }}
                >
                  Keep mine
                </Button>
              </div>
            )}
            <div className="mt-3 px-4 sm:px-[54px]">
              <DocProperties
                doc={doc}
                canEdit={canEdit}
                owner={owner}
                tagEditor={tagEditor}
                onSettings={() => setSettingsOpen(true)}
              />
            </div>
            <div className="mt-6" onFocusCapture={warnBeforeEdit}>
              <Suspense fallback={<BodySkeleton />}>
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
            className="sticky top-12 flex h-[calc(100dvh-3rem)] w-85 shrink-0 flex-col border-l bg-background"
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
            <Button
              variant="ghost"
              className="h-11 flex-col gap-0.5 px-3 text-xs"
              onClick={() => editorHandle.current?.focus()}
            >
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
    </div>
  );
}

/** A page that has not loaded: its trail so far and the doc skeleton, after the shared 150 ms delay. */
function DocLoading({ trail }: { trail: Crumb[] }) {
  const late = useSkeletonDelay(true);
  return (
    <>
      <PageHeader trail={trail} />
      {late && <PageSkeleton kind="doc" />}
    </>
  );
}

/** The body while the editor's code loads: three text bars at the column's width. */
function BodySkeleton() {
  const late = useSkeletonDelay(true);
  if (!late) return null;
  return (
    <div role="status" aria-label="Loading the page" className="grid gap-3 px-4 sm:px-[54px]">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-11/12" />
      <Skeleton className="h-4 w-2/3" />
    </div>
  );
}
