import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { AppWindow, Link2, Pen, Pin, PinOff, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { checkUiPageSpec } from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Hint } from '@/components/Hint';
import { Empty } from '@/components/ui/empty';
import { Toolbar } from '@/components/ui/toolbar';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import type { Crumb } from '@/components/ui/breadcrumb';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { NotFound } from '@/shell/NotFound';
import { useSkeletonDelay } from '@/shell/QueryState';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';
import { copyLink } from '@/knowledge/rows';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { AppPageBody } from './AppPageBody';
import { AppPageSkeleton } from './AppPageSkeleton';
import { appPageUrl, getAppPage, removeAppPage, updateAppPage, type AppPage } from './core';
import { useOptionalQuery } from './useOptionalQuery';
import '@/databases/databases.css';

/** The longest title the core keeps (ui_pages.rs TITLE_MAX). */
const TITLE_MAX = 200;

/** `/w/:workspaceId/apps/:pageId` and `/w/:workspaceId/p/:projectId/apps/:pageId`. */
export function AppPageRoute() {
  const { pageId } = useParams();
  return <AppPageView key={pageId} pageId={pageId ?? ''} />;
}

function knowledgeUrl(workspaceId: string, projectId?: string) {
  return `/w/${workspaceId}${projectId ? `/p/${projectId}` : ''}/docs`;
}

/** Project, Knowledge, its folder, then the page: the trail a page in Knowledge has (spec 4.4). */
function parents(w: WorkspaceData, page: Pick<AppPage, 'projectId' | 'folderId'> | null, projectId?: string): Crumb[] {
  const project = page?.projectId ?? projectId;
  const folder = page?.folderId ? w.folders.find((f) => f._id === page.folderId) : undefined;
  return [
    ...(project ? [homeCrumb(w, project)] : []),
    { label: 'Knowledge', to: knowledgeUrl(w.workspace._id, project) },
    ...(folder && project ? [{ label: folder.name, to: `/w/${w.workspace._id}/p/${project}/f/${folder._id}` }] : []),
  ];
}

export function AppPageView({ pageId }: { pageId: string }) {
  const w = useWorkspace();
  const { projectId } = useParams();
  const result = useOptionalQuery(getAppPage, { pageId });
  const late = useSkeletonDelay(result.status === 'loading');
  const trail = parents(w, null, projectId);
  const back = { label: 'Go to Knowledge', href: knowledgeUrl(w.workspace._id, projectId) };
  if (result.status === 'loading')
    return (
      <>
        <PageHeader trail={[...trail, { label: 'App page' }]} />
        <PageBody width="full">{late && <AppPageSkeleton title />}</PageBody>
      </>
    );
  if (result.status === 'missing')
    return (
      <>
        <PageHeader trail={[...trail, { label: 'App page' }]} />
        <div className="relative flex-1">
          <Empty
            line="App pages need the KRNL OS core, and this copy does not have it"
            action={{ label: back.label, href: back.href }}
          />
        </div>
      </>
    );
  if (result.status === 'error')
    return (
      <>
        <PageHeader trail={[...trail, { label: 'App page' }]} />
        <div className="relative flex-1">
          <Empty texture={false} line={errorText(result.error)} action={{ label: back.label, href: back.href }} />
        </div>
      </>
    );
  if (!result.value) return <NotFound kind="record" noun="app page" parent={trail} back={back} />;
  return <Loaded page={result.value} />;
}

function Loaded({ page }: { page: AppPage }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const update = useMutation(updateAppPage);
  const remove = useMutation(removeAppPage);
  const title = useRef<HTMLInputElement>(null);
  const checked = useMemo(() => checkUiPageSpec(page.spec), [page.spec]);
  const description = checked.ok ? checked.value.description : undefined;
  // The page is read live, so a save names the version it was made against, even after a change elsewhere.
  const version = page.version;

  const setPinned = (pinned: boolean) =>
    update({ pageId: page._id, expectedVersion: version, pinned }).then(
      () => toast(pinned ? 'Pinned to the top of Knowledge' : 'Unpinned'),
      (e: unknown) => toast.error(errorText(e)),
    );

  const leaveTo = knowledgeUrl(page.workspaceId, page.projectId);
  const onDelete = async () => {
    // The core keeps no way back for a deleted page, so it asks first (spec 3.11, a record without a restore path).
    const yes = await confirmAction({
      title: `Delete “${page.title}”?`,
      description: 'The databases it shows, and their rows, stay as they are.',
      confirmLabel: 'Delete page',
      destructive: true,
    });
    if (!yes) return;
    try {
      await remove({ pageId: page._id, expectedVersion: version });
      toast('App page deleted');
      navigate(leaveTo);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  const more: MenuItemSpec[] = [
    ...(page.canEdit ? [{ id: 'rename', label: 'Rename', icon: Pen, onSelect: () => title.current?.focus() }] : []),
    { id: 'link', label: 'Copy link', icon: Link2, onSelect: () => copyLink(appPageUrl(page)) },
    ...(page.canEdit
      ? [
          { separator: true } as const,
          { id: 'delete', label: 'Delete', icon: Trash2, danger: true, onSelect: () => void onDelete() },
        ]
      : []),
  ];
  const pinLabel = page.pinned ? 'Unpin from the top of Knowledge' : 'Pin to the top of Knowledge';

  return (
    <>
      <PageHeader
        trail={[...parents(w, page), { label: page.title }]}
        actions={
          <Toolbar
            action={
              page.canEdit ? (
                <Hint label={pinLabel}>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={pinLabel}
                    aria-pressed={!!page.pinned}
                    data-slot="toolbar-action"
                    onClick={() => void setPinned(!page.pinned)}
                  >
                    {page.pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
                  </Button>
                </Hint>
              ) : undefined
            }
            more={more}
          />
        }
      />
      <PageBody width="full">
        <div data-app-page={page._id} className="min-w-0">
          <div className="db-title-row">
            <span className="db-title-icon" aria-hidden>
              {page.icon ?? <AppWindow />}
            </span>
            <PageTitle
              ref={title}
              title={page.title}
              readOnly={!page.canEdit}
              onRename={(next) => update({ pageId: page._id, expectedVersion: version, title: next })}
            />
          </div>
          {description && <p className="db-description">{description}</p>}
          <div className="mt-6">
            <AppPageBody page={page} />
          </div>
        </div>
      </PageBody>
    </>
  );
}

function PageTitle({
  ref,
  title,
  readOnly,
  onRename,
}: {
  ref: React.Ref<HTMLInputElement>;
  title: string;
  readOnly: boolean;
  onRename: (title: string) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState(title);
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(title);
  }, [title]);
  return (
    <Input
      ref={ref}
      id="app-page-title"
      aria-label="App page name"
      className="db-title"
      value={draft}
      maxLength={TITLE_MAX}
      readOnly={readOnly}
      onFocus={() => {
        editing.current = true;
      }}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !composing(e)) e.currentTarget.blur();
        if (e.key === 'Escape') {
          setDraft(title);
          e.currentTarget.blur();
        }
      }}
      onBlur={() => {
        editing.current = false;
        const next = draft.trim();
        if (!next || next === title) return setDraft(title);
        onRename(next).catch((e: unknown) => {
          setDraft(title);
          toast.error(errorText(e));
        });
      }}
    />
  );
}
