import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { Ellipsis, AppWindow, Pin, PinOff, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import {
  IntelligentUiPage,
  checkUiPageSpec,
  repairBinding,
  type BindingRepair,
  type UiAction,
  type UiWidgetDefinitionV1,
} from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { Crumb } from '@/components/ui/breadcrumb';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { useWorkspace, type WorkspaceData } from '@/shell/workspace';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { databaseIdsOf, getAppPage, removeAppPage, updateAppPage, type AppPage } from './core';
import { LiveDatabases } from './liveData';
import { useOptionalQuery } from './useOptionalQuery';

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

function trail(
  w: WorkspaceData,
  page: Pick<AppPage, 'projectId' | 'folderId' | 'title'> | null,
  projectId?: string,
): Crumb[] {
  const project = page?.projectId ?? projectId;
  const knowledge = knowledgeUrl(w.workspace._id, project);
  const folder = page?.folderId ? w.folders.find((f) => f._id === page.folderId) : undefined;
  return [
    homeCrumb(w, project),
    { label: project ? 'Knowledge' : 'All knowledge', to: knowledge },
    ...(folder && project ? [{ label: folder.name, to: `/w/${w.workspace._id}/p/${project}/f/${folder._id}` }] : []),
    { label: page?.title ?? 'App page' },
  ];
}

export function AppPageView({ pageId }: { pageId: string }) {
  const w = useWorkspace();
  const { projectId } = useParams();
  const result = useOptionalQuery(getAppPage, { pageId });
  if (result.status === 'loading') return <PageHeader title="Opening app page…" />;
  if (result.status !== 'ok' || !result.value)
    return (
      <>
        <PageHeader trail={trail(w, null, projectId)} />
        <Empty title="This app page is not here">
          {result.status === 'missing'
            ? 'App pages need the KRNL OS core, and this copy does not have it.'
            : result.status === 'error'
              ? errorText(result.error)
              : 'It may have been deleted, or it is in a folder you cannot see.'}
        </Empty>
      </>
    );
  return <Loaded page={result.value} />;
}

function Loaded({ page }: { page: AppPage }) {
  const w = useWorkspace();
  const navigate = useNavigate();
  const update = useMutation(updateAppPage);
  const remove = useMutation(removeAppPage);
  const addRows = useMutation(api.databases.rowsAdd);
  const updateRows = useMutation(api.databases.rowsUpdate);
  const databaseIds = useMemo(() => databaseIdsOf(page.spec), [page.spec]);
  const checked = useMemo(() => checkUiPageSpec(page.spec), [page.spec]);
  const description = checked.ok ? checked.value.description : undefined;
  const widgets = useMemo(
    () => page.widgets.filter((d): d is UiWidgetDefinitionV1 => typeof d.htmlBundle === 'string'),
    [page.widgets],
  );
  // The page is read live, so a save names the version it was made against, even after a change elsewhere.
  const version = page.version;

  const execute = useCallback(
    async (action: UiAction) => {
      if (action.type === 'open_url') {
        if (action.url.startsWith('/')) navigate(action.url);
        else window.open(action.url, '_blank', 'noopener,noreferrer');
        return;
      }
      if (action.type === 'db_row_create')
        await addRows({ databaseId: action.databaseId as Id<'databases'>, rows: [action.values ?? {}] });
      else
        await updateRows({
          databaseId: action.databaseId as Id<'databases'>,
          edits: [{ rowId: action.rowId as Id<'databaseRows'>, values: action.values }],
        });
    },
    [addRows, updateRows, navigate],
  );

  const repair = useCallback(
    (fix: BindingRepair) => {
      if (!checked.ok) return;
      const spec = repairBinding(checked.value, fix);
      if (!spec) return void toast.error('That property cannot go there.');
      update({ pageId: page._id, expectedVersion: version, spec }).then(
        () => toast.success('Binding repaired'),
        (e) => toast.error(errorText(e)),
      );
    },
    [checked, update, page._id, version],
  );

  const setPinned = (pinned: boolean) =>
    update({ pageId: page._id, expectedVersion: version, pinned }).catch((e) => toast.error(errorText(e)));

  const leaveTo = knowledgeUrl(page.workspaceId, page.projectId);
  const onDelete = async () => {
    const yes = await confirmAction({
      title: `Delete “${page.title}”?`,
      description:
        'The page goes for everyone who can see it. The databases it shows, and their rows, stay as they are.',
      confirmLabel: 'Delete page',
      destructive: true,
    });
    if (!yes) return;
    try {
      await remove({ pageId: page._id, expectedVersion: version });
      toast.success('App page deleted');
      navigate(leaveTo);
    } catch (e) {
      toast.error(errorText(e));
    }
  };

  return (
    <>
      <PageHeader trail={trail(w, page)}>
        {page.canEdit && (
          <>
            <Button
              size="sm"
              variant="ghost"
              aria-pressed={!!page.pinned}
              onClick={() => void setPinned(!page.pinned)}
              title={page.pinned ? 'Unpin from the top of Knowledge' : 'Pin to the top of Knowledge'}
            >
              {page.pinned ? <PinOff /> : <Pin />}
              {page.pinned ? 'Unpin' : 'Pin'}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="App page actions" />}>
                <Ellipsis />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-48">
                <DropdownMenuItem onClick={() => document.getElementById('app-page-title')?.focus()}>
                  Rename
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => void onDelete()}>
                  <Trash2 />
                  Delete
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        )}
      </PageHeader>
      <div className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6" data-app-page={page._id}>
        <div className="flex items-start gap-3">
          <span className="mt-1 flex w-7 shrink-0 justify-center text-xl leading-none" aria-hidden>
            {page.icon ?? <AppWindow className="size-6 text-muted-foreground" />}
          </span>
          <div className="min-w-0 flex-1">
            <PageTitle
              title={page.title}
              readOnly={!page.canEdit}
              onRename={(title) => update({ pageId: page._id, expectedVersion: version, title })}
            />
            {description && <p className="mt-1 text-sm text-muted-foreground">{description}</p>}
          </div>
        </div>
        <LiveDatabases workspaceId={page.workspaceId} databaseIds={databaseIds}>
          {(data) =>
            data.loading ? (
              <p className="text-sm text-muted-foreground" aria-busy>
                Loading data…
              </p>
            ) : (
              <>
                {data.truncated.map((t) => (
                  <p key={t.name} className="text-sm text-muted-foreground">
                    {t.name} has {t.total.toLocaleString('en-IN')} rows. This page reads the first 5,000, so its totals
                    count those only.
                  </p>
                ))}
                {/* A database that could not be read may still be there: its blocks would wrongly say it
                    was deleted and offer to rebind them, so the page waits for it instead. */}
                {data.failures.length ? (
                  data.failures.map((message, i) => (
                    <p key={i} role="alert" className="text-sm text-destructive">
                      This page's data could not be read: {message}
                    </p>
                  ))
                ) : (
                  <IntelligentUiPage
                    spec={page.spec}
                    hideHeader
                    data={data.source}
                    widgets={widgets}
                    onExecuteAction={page.canEdit ? execute : undefined}
                    onRepairBinding={page.canEdit ? repair : undefined}
                  />
                )}
              </>
            )
          }
        </LiveDatabases>
      </div>
    </>
  );
}

function PageTitle({
  title,
  readOnly,
  onRename,
}: {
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
    <input
      id="app-page-title"
      aria-label="App page name"
      className="w-full min-w-0 truncate bg-transparent text-xl font-semibold tracking-display text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring read-only:cursor-default"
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
        onRename(next).catch((e) => {
          setDraft(title);
          toast.error(errorText(e));
        });
      }}
    />
  );
}
