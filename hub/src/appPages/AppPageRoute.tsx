import { PageBar } from '@/components/PageBar';
import { useEffect, useMemo, useRef, useState } from 'react';
import { longDay } from '@/lib/dates';
import { api } from '../../shared/api';
import { aiName } from '@/lib/aiName';
import { useConnectedAIs } from '@/agents/useConnectedAIs';
import { SummonDialog } from '@/agents/SummonDialog';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { Ellipsis, ArrowUp, Pin, PinOff, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { checkUiPageSpec } from '@/components/intelligent-ui';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Empty } from '@/components/ui/empty';
import { Hint } from '@/components/Hint';
import { TitleField } from '@/components/TitleField';
import { composing } from '@/lib/keys';
import { PageBody } from '@/shell/PageBody';
import { useWorkspace } from '@/shell/workspace';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { AppPageBody } from './AppPageBody';
import { APP_PAGES_UNAVAILABLE, getAppPage, removeAppPage, updateAppPage, type AppPage } from './core';
import { useOptionalQuery } from './useOptionalQuery';

/** The longest title the core keeps (ui_pages.rs TITLE_MAX). */
const TITLE_MAX = 200;

/** `/w/:workspaceId/apps/:pageId` and `/w/:workspaceId/p/:projectId/apps/:pageId`. */
export function AppPageRoute() {
  const { pageId } = useParams();
  return <AppPageView key={pageId} pageId={pageId ?? ''} />;
}

/** Where a page is listed: its project's Docs, or the workspace's for one in no project. */
function listUrl(workspaceId: string, projectId?: string) {
  return `/w/${workspaceId}${projectId ? `/p/${projectId}` : ''}/docs`;
}

export function AppPageView({ pageId }: { pageId: string }) {
  const w = useWorkspace();
  const { projectId } = useParams();
  const result = useOptionalQuery(getAppPage, { pageId });
  if (result.status === 'loading') return <PageBar up={{ label: 'Docs', to: listUrl(w.workspace._id, projectId) }} />;
  if (result.status !== 'ok' || !result.value)
    return (
      <>
        <PageBar up={{ label: 'Docs', to: listUrl(w.workspace._id, projectId) }} />
        <Empty
          line="This app page is not here"
          hint={
            result.status === 'missing'
              ? `${APP_PAGES_UNAVAILABLE}.`
              : result.status === 'error'
                ? errorText(result.error)
                : 'It may have been deleted, or it is in a folder you cannot see.'
          }
        />
      </>
    );
  return <Loaded page={result.value} />;
}

function Loaded({ page }: { page: AppPage }) {
  const heading = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const members = useQuery(api.members.list, page.createdBy ? { workspaceId: page.workspaceId } : 'skip');
  const maker = members?.find((m) => m.member._id === page.createdBy)?.member;
  const agents = useConnectedAIs(page.canEdit, page.projectId);
  const [asking, setAsking] = useState(false);
  const update = useMutation(updateAppPage);
  const remove = useMutation(removeAppPage);
  const checked = useMemo(() => checkUiPageSpec(page.spec), [page.spec]);
  const description = checked.ok ? checked.value.description : undefined;
  // The page is read live, so a save names the version it was made against, even after a change elsewhere.
  const version = page.version;

  const setPinned = (pinned: boolean) =>
    update({ pageId: page._id, expectedVersion: version, pinned }).catch((e) => toast.error(errorText(e)));

  const leaveTo = listUrl(page.workspaceId, page.projectId);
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
      <PageBar up={{ label: 'Docs', to: leaveTo }} title={page.title} under={heading}>
        {page.canEdit && (
          <>
            <Hint label={page.pinned ? 'Unpin' : 'Pin'}>
              <Button
                size="sm"
                variant="ghost"
                aria-pressed={!!page.pinned}
                onClick={() => void setPinned(!page.pinned)}
              >
                {page.pinned ? <PinOff /> : <Pin />}
                {page.pinned ? 'Unpin' : 'Pin'}
              </Button>
            </Hint>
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
      </PageBar>
      {/* An App Page is a dashboard of blocks: it takes the whole panel, as a database does (spec 2.7). */}
      <PageBody width="full">
        <div className="space-y-5" data-app-page={page._id}>
          <div ref={heading} className="flex flex-wrap items-center gap-3">
            {page.icon && (
              <span className="text-xl" aria-hidden>
                {page.icon}
              </span>
            )}
            <div className="min-w-0 flex-1">
              <h1 className="page-name" aria-label={page.title}>
                <PageTitle
                  title={page.title}
                  readOnly={!page.canEdit}
                  onRename={(title) => update({ pageId: page._id, expectedVersion: version, title })}
                />
              </h1>
              <p className="text-base text-muted-foreground">
                {maker
                  ? 'Made by ' + (maker.kind === 'agent' ? aiName(maker.name) : maker.name)
                  : page.createdAt
                    ? 'Created'
                    : ''}
                {page.createdAt && (
                  <time dateTime={new Date(page.createdAt).toISOString()}> on {longDay(page.createdAt)}</time>
                )}
              </p>
            </div>
          </div>
          {description && <p className="max-w-prose text-md text-muted-foreground">{description}</p>}
          <AppPageBody page={page} />
          {agents.length > 0 && (
            <Button
              variant="ghost"
              className="w-full justify-between bg-muted text-base"
              onClick={() => setAsking(true)}
            >
              Ask for a change to this app <ArrowUp />
            </Button>
          )}
          {asking && page.canEdit && (
            <SummonDialog
              projectId={page.projectId}
              onClose={() => setAsking(false)}
              target={{
                agents,
                context: `Change KRNL OS app page ${page._id}. Read it with ui_page_get before using ui_page_update.`,
              }}
            />
          )}
        </div>
      </PageBody>
    </>
  );
}

/** Enter or leaving the field saves the name. Escape puts the saved name back. */
export function PageTitle({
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
  // Escape blurs the field before React has re-rendered, so the blur still sees the typed draft: this says not to save it.
  const cancelled = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(title);
  }, [title]);
  return (
    <TitleField
      id="app-page-title"
      aria-label="App page name"
      className="w-full min-w-0 bg-transparent shell-title text-foreground read-only:cursor-default"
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
          cancelled.current = true;
          setDraft(title);
          e.currentTarget.blur();
        }
      }}
      onBlur={() => {
        editing.current = false;
        if (cancelled.current) {
          cancelled.current = false;
          return setDraft(title);
        }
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
