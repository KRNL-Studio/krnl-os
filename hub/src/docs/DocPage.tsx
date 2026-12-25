import { useServerReason } from '@/components/serverAction';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { DocEditor as Editor } from '@/lib/lazyPages';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import {
  Archive,
  Copy,
  Download,
  History,
  MoreHorizontal,
  PanelRight,
  Send,
  Settings2,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import '@blocknote/shadcn/style.css';
import './blocknote.css';
import './page.css';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { DocumentDetails } from '@/knowledge/DocumentDetails';
import { downloadFile } from '@/knowledge/templates';
import { saveProblem } from '@/lib/saveDownload';
import { documentUrl, markdownHeading } from '@/knowledge/document';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { PageSkeleton } from '@/components/ui/skeleton';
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
import { BodySkeleton } from './BodySkeleton';
import { NotFound } from '@/shell/NotFound';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { useRoom } from './useRoom';
import type { Writer } from './carets';
import { errorText } from '@/lib/errors';
import type { Crumb } from '@/components/ui/breadcrumb';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet';
import { DocProperties, type DocOwner } from './DocProperties';
import { useTagEditor } from './useTagEditor';
import { acknowledgeTitle, blurSavesTitle, normalizeTitle, serverTitleChange, TITLE_SAVE_MS } from './saveState';
import { DocContextRail, DocToc, type RailTab } from './DocContextRail';
import type { DocEditorHandle, OutlineItem } from './DocEditor';
import { useReadableExport } from './useReadableExport';
import { aiName } from '@/lib/aiName';
import { composing } from '@/lib/keys';
import { useOverSleep } from '@/lib/overSleep';
import { PanelBoundary } from '@/shell/PanelBoundary';
import { Hint } from '@/components/Hint';
import { PageBar } from '@/components/PageBar';

const FONTS = [
  { value: 'default', label: 'Default', family: 'var(--font-display)' },
  { value: 'sans', label: 'Sans', family: 'var(--font-sans)' },
  { value: 'serif', label: 'Serif', family: 'Georgia, serif' },
];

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

/** A long name is set as a sentence, not as a poster (page.css). */
const longTitle = (title: string) => (title.length > 70 ? 'very' : title.length > 28 ? '' : undefined);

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
  const [reader, setReader] = useState<HTMLDivElement | null>(null);
  const room = useRoom(reader);
  // The panel sits beside the text where there is room for both, and opens over it where there is not.
  const sheet = room === 'text';
  const reason = useServerReason();
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const tagEditor = useTagEditor();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [editorGeneration, setEditorGeneration] = useState(0);
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [writing, setWriting] = useState<string[]>([]);
  const [panelOpen, setPanelOpen] = useState(readPanel);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [railTab, setRailTab] = useOverSleep<RailTab>('doc.tab', 'outline');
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

  const knowledge: Crumb[] = [homeCrumb(w, entry?.project._id), { label: 'Docs', to: back }];
  // A workspace page has the list beside it, or its own way back to it on a phone.
  const library = entry && { label: 'Docs', to: back };
  if (!wellFormed || data === null)
    return <NotFound kind="record" noun="page" parent={knowledge} back={{ label: 'Go to Docs', href: back }} />;
  if (data === undefined) return <DocLoading up={library} />;

  const { doc, canEdit } = data;
  // A decision is read in the list of them, and this is where the rest of it is written.
  const list = doc.docType === 'decision' ? { label: 'Decisions', to: back.replace(/docs$/, 'decided') } : library;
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
      <div className="docs-reader" data-doc-font={doc.font ?? 'default'}>
        <PageBar up={list}>
          {deletable && (
            <DropdownMenu>
              <Hint label="Page actions">
                <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Page actions" />}>
                  <MoreHorizontal />
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent align="end" width="sm">
                <DropdownMenuItem variant="destructive" onClick={() => setDeleteOpen(true)}>
                  <Trash2 /> Delete forever
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </PageBar>
        <div className="docs-spread">
          <article className="docs-page" data-archived>
            <h1 id="doc-title" data-long={longTitle(doc.title)}>{normalizeTitle(doc.title)}</h1>
            <p className="doc-by">
              This page is archived.{canEdit && tagEditor.original && ' Restore it to finish editing its tags.'}
            </p>
            {canEdit ? (
              <Button requiresServer variant="secondary" disabled={busy} onClick={() => void restore()}>Restore</Button>
            ) : (
              <Button variant="secondary" render={<Link to={back} />}>Go to Docs</Button>
            )}
          </article>
        </div>
        <DeleteForeverDialog
          target={{ kind: 'doc', id: doc._id }}
          archived
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onDeleted={() => navigate(back)}
        />
      </div>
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
      } else await downloadFile(name, `${markdownHeading(name)}\n\n${exported.markdown}`, 'md');
    } catch (error) {
      toast.error(saveProblem(error));
    } finally {
      setBusy(false);
    }
  };
  const exportJson = async () => {
    setBusy(true);
    try {
      const exported = await exportPage({ docId: doc._id });
      await downloadFile(doc.title, JSON.stringify(exported, null, 2), 'json');
    } catch (error) {
      toast.error(saveProblem(error));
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
  const showPanel = (open: boolean) => {
    if (sheet) setSheetOpen(open);
    else {
      setPanelOpen(open);
      writePanel(open);
    }
  };
  const panelShown = sheet ? sheetOpen : panelOpen;
  const jump = (blockId: string) => editorHandle.current?.jump(blockId);
  const restored = () => setEditorGeneration((generation) => generation + 1);

  // Back to the page this one is under, or its folder, or the list it is in. A nested page's folder is its top page's.
  const folderId = doc.folderId ?? parent?.doc.folderId ?? grandparent?.doc.folderId;
  const folder = folderId ? w.folders.find((f) => f._id === folderId) : undefined;
  const up = parent?.doc
    ? { label: normalizeTitle(parent.doc.title), to: pageLink(parent.doc) }
    : folder && entry
      ? { label: folder.name, to: `/w/${w.workspace._id}/p/${folder.projectId}/f/${folder._id}` }
      : list;
  const whoIs = (id?: string): DocOwner | undefined => {
    const row = members?.find((m) => m.member._id === id);
    if (row) return { name: aiName(row.member.name), agent: row.member.kind === 'agent', avatarUrl: row.avatarUrl };
    const archived = archivedNames?.find((a) => a.id === id);
    return archived && { name: aiName(archived.name), agent: true };
  };
  // An AI someone connected is named by its app, and by whom it writes for when that is someone else. What the reader
  // types in another window is their own, so it gets no name.
  const writerName = ({ member, app }: Writer) => {
    const mine = member === w.me._id;
    if (!app) return mine ? undefined : whoIs(member)?.name;
    const who = whoIs(member)?.name;
    return !who || mine ? app : `${app}, for ${who}`;
  };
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
        onClose={() => showPanel(false)}
      />
    </PanelBoundary>
  );
  const requestable = canEdit && (doc.status ?? 'draft') === 'draft';

  return (
    <div ref={setReader} className="docs-reader" data-doc-font={doc.font ?? 'default'}>
      <PageBar up={up} title={normalizeTitle(title || doc.title)} under={titleRef}>
        <Hint label={panelShown ? 'Hide panel' : 'Show panel'}>
          <Button variant="ghost" size="icon" aria-label="Panel" aria-pressed={panelShown} onClick={() => showPanel(!panelShown)}>
            <PanelRight />
          </Button>
        </Hint>
        <DropdownMenu>
          <Hint label="Page actions">
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label="Page actions" />}>
              <MoreHorizontal />
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" width="md" className="doc-menu">
            {canEdit && (
              <>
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
                    {FONTS.map(({ value, label, family }) => (
                      <DropdownMenuRadioItem key={value} value={value} style={{ fontFamily: family }}>
                        {label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
              </>
            )}
            {requestable && (
              <DropdownMenuItem why={reason} disabled={busy} onClick={() => void requestReview()}>
                <Send /> Request review
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => { setRailTab('revisions'); showPanel(true); }}>
              <History /> History
            </DropdownMenuItem>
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
                <DropdownMenuItem why={reason} disabled={busy} onClick={() => void archive()}>
                  <Archive /> Archive page
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </PageBar>
      <div className="docs-spread">
        <article className="docs-page">
          <h1 className="sr-only">{title || 'Untitled'}</h1>
          <label htmlFor="doc-title" className="sr-only">
            Title
          </label>
          <TitleField
            key={doc.font ?? 'default'}
            id="doc-title"
            // Its own large size stands on a phone, where a field is otherwise 16 px.
            className="font-display"
            ref={titleRef}
            data-kept
            value={title}
            readOnly={!canEdit}
            placeholder="Untitled"
            data-long={longTitle(title)}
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
          />
          {remoteTitle !== null && (
            <Card role="status" className="docs-note">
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
            </Card>
          )}
          <DocProperties
            doc={doc}
            canEdit={canEdit}
            owner={whoIs(doc.createdBy)}
            editor={whoIs(doc.updatedBy)?.name}
            writing={writing}
            tagEditor={tagEditor}
            onSettings={() => setSettingsOpen(true)}
          />
          <div className="docs-body" onFocusCapture={warnBeforeEdit}>
            <Suspense fallback={<BodySkeleton />}>
              <Editor
                key={`${doc._id}:${editorGeneration}`}
                docId={doc._id}
                workspaceId={doc.workspaceId}
                projectId={doc.projectId ?? null}
                editable={canEdit}
                member={w.me._id}
                writerName={writerName}
                onWriting={setWriting}
                onReady={setHandle}
                onOutline={setOutline}
              />
            </Suspense>
          </div>
        </article>
        {room === 'margin' && !panelOpen && <DocToc items={outline} onJump={jump} />}
        {!sheet && panelOpen && (
          <aside aria-label="Page panel" className="docs-panel">
            {panel}
          </aside>
        )}
      </div>
      {sheet && (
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

/** A page that has not loaded: the way back, and the shape of a page after the shared 150 ms delay. */
function DocLoading({ up }: { up?: { label: string; to: string } | null }) {
  const late = useSkeletonDelay(true);
  return (
    <div className="docs-reader">
      <PageBar up={up} />
      {late && <PageSkeleton kind="doc" className="doc-waiting" />}
    </div>
  );
}
