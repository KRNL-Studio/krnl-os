import { lazy, Suspense, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, Navigate, Route, Routes, useNavigate, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ArrowRight, Plus, Settings2, Text, UserPlus } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { Textarea } from '@/components/ui/textarea';
import { Empty } from '@/components/ui/empty';
import { List, ListRow } from '@/components/ui/list-row';
import { ListSkeleton, PageSkeleton, type PageSkeletonKind } from '@/components/ui/skeleton';
import { Toolbar } from '@/components/ui/toolbar';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { cn } from '@/lib/utils';
import { errorText } from '@/lib/errors';
import { Avatar } from '@/shell/Avatar';
import { BoardsPage } from '@/boards/BoardsPage';
import { PriorityIcon, StatusIcon, type Status } from '@/issues/meta';
import { NewIssueDialog } from '@/issues/NewIssue';
import { ProjectChat } from '@/chat/ChatPage';
import { IssuesPage } from '@/issues/IssuesPage';
import { IssueDetail } from '@/issues/IssueDetail';
import { ChangelogPage } from '@/github/ChangelogPage';
import { ReleasesPage } from '@/releases/ReleasesPage';
import { ReleaseDetail } from '@/releases/ReleaseDetail';
import { ProductDocsPage } from '@/productDocs/ProductDocsPage';
import { DocsPage } from '@/docs/DocsPage';
import { PageBody, PageHeader, PageSection } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { NotFound, RouteNotFound } from '@/shell/NotFound';
import { InviteDialog } from '@/shell/InviteDialog';
import { useLocality } from '@/shell/locality';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { FolderPage } from '@/folders/FolderPage';
import { ProjectSettings, usePeople } from './ProjectSettings';
import { useProjectTools } from './projectTools';

const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const DatabasePage = lazy(() => import('@/databases/DatabasePage').then((m) => ({ default: m.DatabasePage })));
const DocPage = lazy(() => import('@/docs/DocPage').then((m) => ({ default: m.DocPage })));
const AppPagesPage = lazy(() => import('@/appPages/AppPagesPage').then((m) => ({ default: m.AppPagesPage })));
const AppPageRoute = lazy(() => import('@/appPages/AppPageRoute').then((m) => ({ default: m.AppPageRoute })));
const BoardRoute = lazy(() => import('@/boards/BoardPage').then((m) => ({ default: m.BoardRoute })));
const DevmodePage = lazy(() => import('@/devmode/DevmodePage').then((m) => ({ default: m.DevmodePage })));

export function ProjectPage() {
  const { projectId } = useParams();
  const entry = useProject(projectId);
  if (!entry) return <ProjectNotFound />;
  // Nothing in a project being deleted for good opens, or asks the server about it, while it goes (KOB-35).
  if (entry.project.deletingAt) return <ProjectNotFound />;
  const wait = (label: string, kind: PageSkeletonKind) => <Waiting label={label} kind={kind} />;
  return (
    <Routes>
      <Route index element={<Overview key={projectId} />} />
      <Route path="chat/:channelId?" element={<ProjectChat />} />
      <Route path="issues" element={<IssuesPage />} />
      <Route path="issues/:issueId" element={<IssueDetail />} />
      <Route path="changelog" element={<ChangelogPage />} />
      <Route path="releases" element={<ReleasesPage />} />
      <Route path="releases/:releaseId" element={<ReleaseDetail />} />
      <Route path="product-docs" element={<ProductDocsPage />} />
      <Route path="devmode" element={<Suspense fallback={wait('Dev mode', 'list')}><DevmodePage /></Suspense>} />
      <Route path="docs" element={<DocsPage />} />
      <Route path="databases/:databaseId/rows/:rowId" element={<Suspense fallback={wait('Knowledge', 'record')}><RowPage /></Suspense>} />
      <Route path="databases/:databaseId" element={<Suspense fallback={wait('Knowledge', 'list')}><DatabasePage /></Suspense>} />
      <Route path="docs/:docId" element={<Suspense fallback={wait('Knowledge', 'doc')}><DocPage /></Suspense>} />
      <Route path="apps" element={<Suspense fallback={wait('Apps', 'list')}><AppPagesPage /></Suspense>} />
      <Route path="apps/:pageId" element={<Suspense fallback={wait('Apps', 'doc')}><AppPageRoute /></Suspense>} />
      <Route path="boards" element={<BoardsPage />} />
      <Route path="settings/:tab?" element={<ProjectSettings />} />
      {/* The archive and the rules moved into project settings: the old addresses still lead there. */}
      <Route path="archive" element={<Navigate to="../settings/archive" relative="path" replace />} />
      <Route path="rules" element={<Navigate to="../settings/rules" relative="path" replace />} />
      <Route path="f/:folderId" element={<FolderPage />} />
      <Route path="boards/:boardId" element={<Suspense fallback={wait('Boards', 'list')}><BoardRoute /></Suspense>} />
      <Route path="*" element={<ProjectRouteNotFound />} />
    </Routes>
  );
}

/** While a page's code arrives: its header with the trail known from the route, and its skeleton (spec 3.13). */
function Waiting({ label, kind }: { label: string; kind: PageSkeletonKind }) {
  const { projectId } = useParams();
  const w = useWorkspace();
  return (
    <>
      <PageHeader trail={[homeCrumb(w, projectId), { label }]} />
      <PageSkeleton kind={kind} />
    </>
  );
}

/** A project id that is not here, or not yours, or a project being deleted: say so, rather than landing somewhere else. */
function ProjectNotFound() {
  const w = useWorkspace();
  return <NotFound kind="record" noun="project" back={{ label: 'Go to Inbox', href: `/w/${w.workspace._id}/inbox` }} />;
}

type IssueRow = NonNullable<ReturnType<typeof useOpenIssues>>[number];

/** The open issues, most advanced first. */
function useOpenIssues(projectId: Id<'projects'>, skip: boolean) {
  const data = useQuery(api.issues.list, skip ? 'skip' : { projectId });
  if (skip) return [];
  if (!data) return undefined;
  const order: Status[] = ['in_review', 'in_progress', 'todo', 'triage', 'backlog'];
  return data.rows
    .filter((r) => r.issue.status !== 'done' && r.issue.status !== 'canceled')
    .sort((a, b) => order.indexOf(a.issue.status) - order.indexOf(b.issue.status) || (a.issue.priority || 9) - (b.issue.priority || 9));
}

const ISSUE_COLUMNS = ['16px', '56px', '16px'];
const PHONE_COLUMNS = ['56px'];

/**
 * Project overview (spec 7): no cards, three parts in a `list` column, each only when it has something: the
 * description, the open issues (five, then All issues) and the latest activity. The header holds a "⋯" with Settings,
 * Invite when hosted, and the set-up tools that are set up; hosted, the faces of who is here now.
 */
function Overview() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const navigate = useNavigate();
  const local = useLocality() === 'local';
  const mobile = useIsMobile();
  const { project, perms } = useProject(projectId)!;
  const [inviting, setInviting] = useState(false);
  const [describing, setDescribing] = useState(false);
  const [newIssue, setNewIssue] = useState(false);
  // The same rule as projects.update: an admin, or anyone who can edit the project's issues.
  const canManage = isAdmin(w) || perms.issues === 'edit';
  const base = `/w/${w.workspace._id}/p/${project._id}`;
  const people = usePeople(project._id, local);
  const tools = useProjectTools(project._id, base, perms, isAdmin(w));
  const issues = useOpenIssues(project._id, perms.issues === 'none');
  const docs = useQuery(api.docs.list, perms.docs !== 'none' ? { workspaceId: w.workspace._id, projectId: project._id } : 'skip');
  const edits = perms.docs === 'none' ? [] : docs ? [...docs.docs].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8) : undefined;
  const loading = issues === undefined || edits === undefined;

  const more: MenuItemSpec[] = [
    ...(canManage && !project.description ? [{ id: 'describe', label: 'Add description', icon: Text, onSelect: () => setDescribing(true) }] : []),
    { id: 'settings', label: 'Settings', icon: Settings2, onSelect: () => void navigate(`${base}/settings`) },
    ...(!local && isAdmin(w) ? [{ id: 'invite', label: 'Invite', icon: UserPlus, onSelect: () => setInviting(true) }] : []),
    ...(tools.some((t) => t.on && t.key !== 'github') ? [{ separator: true } as const] : []),
    ...tools.filter((t) => t.on && t.key !== 'github').map((t) => ({ id: t.key, label: t.label, icon: t.icon, onSelect: () => void navigate(t.to) })),
  ];
  const live = (people ?? []).filter((p) => p.live);
  const nothing = !loading && !project.description && !describing && !issues.length && !edits.length;

  return (
    <>
      <PageHeader
        trail={[{ label: project.name, markColour: project.color }]}
        actions={
          <>
            {!local && live.length > 1 && <Faces people={live} />}
            <Toolbar more={more} />
          </>
        }
      />
      {nothing ? (
        <Empty
          line="No issues yet"
          action={perms.issues === 'edit' ? { label: 'New issue', icon: Plus, onClick: () => setNewIssue(true) } : undefined}
        />
      ) : (
        <PageBody width="list">
          <Description project={project} canManage={canManage} editing={describing} onEditing={setDescribing} />
          {loading ? (
            <ListSkeleton columns={mobile ? PHONE_COLUMNS : ISSUE_COLUMNS} rows={5} className="mt-8" />
          ) : (
            <>
              <PageSection
                title="Open issues"
                count={issues.length}
                empty={!issues.length}
                action={
                  // Its label ends where the rows' and the activity's text ends, not 8 px short of it.
                  <Button variant="ghost" size="sm" className="-mr-2" render={<Link to={`${base}/issues`} />}>
                    All issues <ArrowRight aria-hidden />
                  </Button>
                }
              >
                <List aria-label="Open issues" columns={mobile ? PHONE_COLUMNS : ISSUE_COLUMNS}>
                  {issues.slice(0, 5).map((r: IssueRow) => (
                    <ListRow
                      key={r.issue._id}
                      href={`${base}/issues/${r.issue._id}`}
                      title={r.issue.title}
                      lead={
                        mobile
                          ? [<span key="k" className="font-mono text-xs text-subtle-foreground">{r.key}</span>]
                          : [
                              <PriorityIcon key="p" priority={r.issue.priority} />,
                              <span key="k" className="font-mono text-xs text-subtle-foreground">
                                {r.key}
                              </span>,
                              <StatusIcon key="s" status={r.issue.status} />,
                            ]
                      }
                    />
                  ))}
                </List>
              </PageSection>
              <PageSection title="Activity" empty={!edits.length}>
                <ul aria-label="Latest edits" className="flex flex-col">
                  {edits.map((d) => (
                    <li key={d._id} className="flex h-7 min-w-0 items-center gap-2 text-xs text-subtle-foreground max-md:h-9">
                      <span className="min-w-0 flex-1 truncate">
                        <span className="text-muted-foreground">{d.updatedBy.name}</span> edited{' '}
                        <Link to={`${base}/docs/${d._id}`} className="text-muted-foreground hover:text-foreground hover:underline">
                          {d.title || 'Untitled'}
                        </Link>
                      </span>
                      <span className="shrink-0 tabular-nums">{formatDistanceToNowStrict(d.updatedAt, { addSuffix: true })}</span>
                    </li>
                  ))}
                </ul>
              </PageSection>
            </>
          )}
        </PageBody>
      )}
      {!local && isAdmin(w) && <InviteDialog open={inviting} onOpenChange={setInviting} projectId={project._id} />}
      {newIssue && <NewIssueDialog projectId={project._id} open onOpenChange={(o) => !o && setNewIssue(false)} />}
    </>
  );
}

/**
 * The project's description, 13 text-2. Someone who may change it clicks it to edit in place; it saves on blur. Empty,
 * it shows nothing until "Add description" in the "⋯" opens the field.
 */
export function Description({ project, canManage, editing, onEditing }: { project: Doc<'projects'>; canManage: boolean; editing: boolean; onEditing: (v: boolean) => void }) {
  const update = useMutation(api.projects.update);
  const text = project.description ?? '';
  // The draft belongs to one project. Going from one project's overview to another's keeps this component
  // mounted, so a draft kept for another project is dropped rather than offered (and saved) here.
  const [kept, setKept] = useState({ projectId: project._id, text });
  const draft = kept.projectId === project._id ? kept.text : text;
  const setDraft = (value: string) => setKept({ projectId: project._id, text: value });
  if (editing)
    return (
      <Textarea
        autoFocus
        aria-label="Description"
        value={draft}
        maxLength={2000}
        rows={3}
        placeholder="What this project is for"
        className="mb-2"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setDraft(text);
            onEditing(false);
          }
        }}
        onBlur={() => {
          onEditing(false);
          const next = draft.trim();
          if (next === text.trim()) return;
          void update({ projectId: project._id, description: next }).catch((e) => {
            setDraft(text);
            toast.error(errorText(e));
          });
        }}
      />
    );
  if (!text) return null;
  if (!canManage) return <p className="mb-2 text-sm whitespace-pre-line text-muted-foreground">{text}</p>;
  return (
    <Hint label="Edit description">
      <Button
        variant="ghost"
        aria-label={`Description: ${text}. Edit`}
        onClick={() => {
          setDraft(text);
          onEditing(true);
        }}
        className={cn('-mx-2 mb-2 h-auto w-[calc(100%+1rem)] justify-start px-2 py-1 text-left text-sm font-normal whitespace-pre-line text-muted-foreground')}
      >
        {text}
      </Button>
    </Hint>
  );
}

/** Who is here now, as a stack of three faces (hosted only, spec 7). */
function Faces({ people }: { people: { id: string; name: string; avatarUrl?: string; kind: string }[] }) {
  const shown = people.slice(0, 3);
  const names = people.map((p) => p.name).join(', ');
  return (
    <Hint label={`Here now: ${names}`}>
      <span role="img" aria-label={`Here now: ${names}`} className="mr-1 flex items-center max-md:hidden">
        {shown.map((p) => (
          <span key={p.id} className="-ml-1 rounded-full ring-1 ring-background first:ml-0">
            <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size="sm" />
          </span>
        ))}
        {people.length > 3 && <span className="ml-1 text-xs text-subtle-foreground tabular-nums">+{people.length - 3}</span>}
      </span>
    </Hint>
  );
}

/** A path inside a project that names nothing: Not found, with the project in the trail and the way to its overview. */
function ProjectRouteNotFound() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const home = homeCrumb(w, projectId);
  return <RouteNotFound parent={[home]} back={{ label: 'Go to overview', href: home.to ?? `/w/${w.workspace._id}/inbox` }} />;
}
