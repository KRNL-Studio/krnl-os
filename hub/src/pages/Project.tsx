import { lazy, Suspense, useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link, Route, Routes, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ArrowRight, Bot, ChevronDown, Settings2, FileText, Folder as FolderIcon, FolderPlus, Table2, UserPlus, Users } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { plural } from '@/lib/selection';
import { Avatar } from '@/shell/Avatar';
import { BoardsPage } from '@/boards/BoardsPage';
import { StatusPill, type Status } from '@/issues/meta';
import { ProjectChat } from '@/chat/ChatPage';
import { IssuesPage } from '@/issues/IssuesPage';
import { IssueDetail } from '@/issues/IssueDetail';
import { ChangelogPage } from '@/github/ChangelogPage';
import { ReleasesPage } from '@/releases/ReleasesPage';
import { ReleaseDetail } from '@/releases/ReleaseDetail';
import { ProductDocsPage } from '@/productDocs/ProductDocsPage';
import { DocsPage } from '@/docs/DocsPage';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { homeCrumb } from '@/shell/crumbs';
import { ProjectMark } from '@/shell/ProjectMark';
import { InviteDialog } from '@/shell/InviteDialog';
import { ProjectSettingsDialog } from '@/shell/ProjectSettingsDialog';
import { ProjectArchive } from './ProjectArchive';
import { ProjectRules } from '@/rules/WorkingRules';
import { useOnline } from '@/shell/presence';
import { PRESETS, presetOf } from '@/shell/access';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { FolderPage } from '@/folders/FolderPage';
import { FolderLock, FolderNameDialog } from '@/folders/FolderUI';
import { useCanOrganise, useFolders } from '@/folders/model';
import { Card } from '@/components/ui/card';

const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const DatabasePage = lazy(() => import('@/databases/DatabasePage').then((m) => ({ default: m.DatabasePage })));
const DocPage = lazy(() => import('@/docs/DocPage').then((m) => ({ default: m.DocPage })));
const AppPageRoute = lazy(() => import('@/appPages/AppPageRoute').then((m) => ({ default: m.AppPageRoute })));
const BoardRoute = lazy(() => import('@/boards/BoardPage').then((m) => ({ default: m.BoardRoute })));
const DevmodePage = lazy(() => import('@/devmode/DevmodePage').then((m) => ({ default: m.DevmodePage })));

export function ProjectPage() {
  const { projectId } = useParams();
  const entry = useProject(projectId);
  if (!entry) return <ProjectNotFound />;
  // Nothing in a project being deleted for good opens, or asks the server about it, while it goes (KOB-35).
  if (entry.project.deletingAt) return <ProjectNotFound going />;
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="chat/:channelId?" element={<ProjectChat />} />
      <Route path="issues" element={<IssuesPage />} />
      <Route path="issues/:issueId" element={<IssueDetail />} />
      <Route path="changelog" element={<ChangelogPage />} />
      <Route path="releases" element={<ReleasesPage />} />
      <Route path="releases/:releaseId" element={<ReleaseDetail />} />
      <Route path="product-docs" element={<ProductDocsPage />} />
      <Route path="devmode" element={<Suspense fallback={<PageHeader title="Opening dev mode…" />}><DevmodePage /></Suspense>} />
      <Route path="docs" element={<DocsPage />} />
      <Route path="databases/:databaseId/rows/:rowId" element={<Suspense fallback={<PageHeader title="Opening row…" />}><RowPage /></Suspense>} />
      <Route path="databases/:databaseId" element={<Suspense fallback={<PageHeader title="Opening database…" />}><DatabasePage /></Suspense>} />
      <Route path="docs/:docId" element={<Suspense fallback={<PageHeader title="Opening doc…" />}><DocPage /></Suspense>} />
      <Route path="apps/:pageId" element={<Suspense fallback={<PageHeader title="Opening app page…" />}><AppPageRoute /></Suspense>} />
      <Route path="boards" element={<BoardsPage />} />
      <Route path="archive" element={<ProjectArchive />} />
      <Route path="rules" element={<ProjectRules />} />
      <Route path="f/:folderId" element={<FolderPage />} />
      <Route path="boards/:boardId" element={<Suspense fallback={<PageHeader title="Opening board…" />}><BoardRoute /></Suspense>} />
      <Route path="*" element={<Coming />} />
    </Routes>
  );
}

/** A project id that is not here, or not yours, or a project being deleted: say so, rather than landing somewhere else. */
function ProjectNotFound({ going = false }: { going?: boolean }) {
  const w = useWorkspace();
  const inbox = `/w/${w.workspace._id}/inbox`;
  return (
    <>
      <PageHeader trail={[{ label: w.workspace.name, to: inbox }, { label: going ? 'Being deleted' : 'Project not found' }]} />
      <Empty
        title={going ? 'This project is being deleted for good' : 'This project is not here'}
        action={{ label: 'Go to inbox', render: <Link to={inbox} /> }}
      >
        {going
          ? 'Everything in it goes with it, so it no longer opens. Pick another project from the sidebar.'
          : 'It may have been removed, or you do not have access to it. Pick another project from the sidebar.'}
      </Empty>
    </>
  );
}

/** Project home: what needs a look, in the order of the Nav v1 sheet. */
function Overview() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const { project, perms } = useProject(projectId)!;
  const [invite, setInvite] = useState(false);
  const [settings, setSettings] = useState(false);
  // The same rule as projects.update: an admin, or anyone who can edit the project's issues.
  const canManage = isAdmin(w) || perms.issues === 'edit';
  const people = usePeople(project._id);
  const base = `/w/${w.workspace._id}/p/${project._id}`;
  return (
    <>
      <PageHeader trail={[{ label: w.workspace.name, to: `/w/${w.workspace._id}/inbox` }, { label: <ProjectMark name={project.name} color={project.color} /> }]}>
        {people && <LiveNow people={people} />}
        {canManage && (
          <Button variant="outline" size="sm" aria-haspopup="dialog" onClick={() => setSettings(true)}>
            <Settings2 /> <span className="max-md:sr-only">Settings</span>
          </Button>
        )}
        {isAdmin(w) && (
          <Button variant="outline" size="sm" aria-haspopup="dialog" onClick={() => setInvite(true)}>
            <UserPlus /> Invite
          </Button>
        )}
      </PageHeader>
      <div className="animate-rise mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
        <div className="flex items-center gap-3.5">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg text-lg font-semibold text-white" style={{ background: project.color }} aria-hidden>
            {project.name[0]}
          </span>
          <div className="min-w-0">
            {project.description ? (
              <p className="text-md whitespace-pre-line">{project.description}</p>
            ) : canManage ? (
              <button type="button" className="text-md text-muted-foreground hover:text-foreground" onClick={() => setSettings(true)}>
                Add a description…
              </button>
            ) : (
              <p className="text-md">{project.name}</p>
            )}
            <p className="mt-0.5 text-xs text-muted-foreground">
              Issues are <span className="font-mono">{project.key}-1</span>, <span className="font-mono">{project.key}-2</span> and so on.
            </p>
          </div>
        </div>
        <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="flex min-w-0 flex-col gap-6">
            {perms.docs !== 'none' && <RecentPages projectId={project._id} to={`${base}/docs`} base={base} />}
            {perms.docs !== 'none' && <DatabasesCard projectId={project._id} base={base} />}
            {perms.docs !== 'none' && <ActivityCard projectId={project._id} />}
            <FoldersRoom projectId={project._id} base={base} />
          </div>
          <div className="flex min-w-0 flex-col gap-6">
            {perms.issues !== 'none' && <OpenIssues projectId={project._id} to={`${base}/issues`} base={base} />}
            {people && <PeopleRoom people={people} />}
          </div>
        </div>
      </div>
      <InviteDialog open={invite} onOpenChange={setInvite} projectId={project._id} />
      <ProjectSettingsDialog project={project} open={settings} onOpenChange={setSettings} />
    </>
  );
}

const ROW = 'project-row flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-muted/60';

function Quiet({ children, to, cta }: { children: React.ReactNode; to?: string; cta?: string }) {
  return (
    <div className="px-2 py-5 text-center text-sm text-muted-foreground">
      <p>{children}</p>
      {to && cta && (
        <Link to={to} className="mt-2 inline-flex items-center gap-1 font-medium text-primary hover:underline">
          {cta} <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}

/** One section of the project home: a title with its count and where it goes, then its rows. */
function HomeCard({
  title,
  count,
  to,
  cta = 'All',
  children,
}: {
  title: string;
  count?: number;
  to?: string;
  cta?: string;
  children: React.ReactNode;
}) {
  return (
    <Card render={<section />} aria-label={title} className="flex min-w-0 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-2 px-4">
        <h2 className="text-sm font-semibold tracking-tight">{title}</h2>
        {count !== undefined && <span className="font-mono text-xs text-muted-foreground tabular-nums">{count}</span>}
        {to && (
          // As tall as the header, so it is a fair target on a phone.
          <Link to={to} className="-mr-1.5 ml-auto inline-flex items-center gap-1 self-stretch rounded-md px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
            {cta} <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        )}
      </header>
      <div className="flex min-w-0 flex-col px-2 pb-2">{children}</div>
    </Card>
  );
}

function RecentPages({ projectId, to, base }: { projectId: Id<'projects'>; to: string; base: string }) {
  const w = useWorkspace();
  const data = useQuery(api.docs.list, { workspaceId: w.workspace._id, projectId });
  const docs = [...(data?.docs ?? [])].sort((a, b) => b.updatedAt - a.updatedAt);
  return (
    <HomeCard title="Recent pages" count={data ? docs.length : undefined} to={to} cta="All knowledge">
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !docs.length ? (
        <Quiet to={to} cta="Write the first doc">No pages yet. Specs, briefs and notes live here.</Quiet>
      ) : (
        <ul>
          {docs.slice(0, 4).map((d) => (
            <li key={d._id}>
              <Link to={`${base}/docs/${d._id}`} className={ROW}>
                {d.icon ? <span className="w-4 shrink-0 text-center text-md leading-none" aria-hidden>{d.icon}</span> : <FileText className="size-4 shrink-0 text-room-docs" aria-hidden />}
                <span className="min-w-0 flex-1 truncate">{d.title}</span>
                <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{d.updatedBy.name.split(' ')[0]}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatDistanceToNowStrict(d.updatedAt, { addSuffix: true })}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </HomeCard>
  );
}

/** The project's databases with their row counts. Opening one goes to its table. */
function DatabasesCard({ projectId, base }: { projectId: Id<'projects'>; base: string }) {
  const w = useWorkspace();
  const data = useQuery(api.databases.list, { workspaceId: w.workspace._id, projectId }) as
    | { _id: Id<'databases'>; name: string; rowCount: number }[]
    | undefined;
  const dbs = data ?? [];
  return (
    <HomeCard title="Databases" count={data ? dbs.length : undefined} to={`${base}/docs`} cta="All knowledge">
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !dbs.length ? (
        <Quiet>No databases yet. Make one from Knowledge.</Quiet>
      ) : (
        <ul>
          {dbs.slice(0, 6).map((d) => (
            <li key={d._id}>
              <Link to={`${base}/databases/${d._id}`} className={ROW}>
                <Table2 className="size-4 shrink-0 text-room-docs" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{d.name}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{plural(d.rowCount, 'row')}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </HomeCard>
  );
}

/** The latest edits to the project's pages: who changed what, and when. */
function ActivityCard({ projectId }: { projectId: Id<'projects'> }) {
  const w = useWorkspace();
  const data = useQuery(api.docs.list, { workspaceId: w.workspace._id, projectId });
  const edits = [...(data?.docs ?? [])].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 5);
  return (
    <HomeCard title="Activity">
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !edits.length ? (
        <Quiet>Nothing edited yet.</Quiet>
      ) : (
        <ul>
          {edits.map((d) => (
            <li key={d._id} className="flex min-w-0 items-baseline gap-2 rounded-lg px-2 py-1.5 text-sm">
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium">{d.updatedBy.name}</span> <span className="text-muted-foreground">edited</span> {d.title}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{formatDistanceToNowStrict(d.updatedAt, { addSuffix: true })}</span>
            </li>
          ))}
        </ul>
      )}
    </HomeCard>
  );
}

/** The open issues, most advanced first, each with its status. */
function OpenIssues({ projectId, to, base }: { projectId: Id<'projects'>; to: string; base: string }) {
  const data = useQuery(api.issues.list, { projectId });
  const rows = data?.rows ?? [];
  const open = rows.filter((r) => r.issue.status !== 'done' && r.issue.status !== 'canceled');
  const order: Status[] = ['in_progress', 'in_review', 'todo', 'backlog'];
  const top = [...open].sort((a, b) => order.indexOf(a.issue.status) - order.indexOf(b.issue.status)).slice(0, 5);
  return (
    <HomeCard title="Open issues" count={data ? open.length : undefined} to={to} cta="All issues">
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !open.length ? (
        <Quiet to={to} cta="Create an issue">Nothing open. New issues land here.</Quiet>
      ) : (
        <ul>
          {top.map((r) => (
            <li key={r.issue._id}>
              <Link to={`${base}/issues/${r.issue._id}`} className={cn(ROW, 'items-start py-2')}>
                <span className="min-w-0 flex-1">
                  <span className="project-issue-title block truncate">{r.issue.title}</span>
                  <span className="mt-1 flex items-center gap-2">
                    <span className="font-mono text-xs text-muted-foreground">{r.key}</span>
                    <StatusPill status={r.issue.status} />
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </HomeCard>
  );
}

// An agent counts as live while its device has checked in recently (as on the Agents page).
const AGENT_LIVE_MS = 3 * 60_000;
const ROLE_LABELS = { owner: 'Owner', admin: 'Admin', member: 'Member', guest: 'Guest' } as const;

type Person = FunctionReturnType<typeof api.members.ofProject>[number] & { live: boolean };

/** Who can reach this project, each marked live or not: you always are, other people while
 *  they have Atlas open, agents while their device keeps checking in. Live first, people
 *  before agents, then the most recently seen. */
function usePeople(projectId: Id<'projects'>): Person[] | undefined {
  const w = useWorkspace();
  const rows = useQuery(api.members.ofProject, { projectId });
  const online = useOnline();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return rows
    ?.map((r) => ({
      ...r,
      live: r.kind === 'agent' ? !!r.lastSeen && now - r.lastSeen < AGENT_LIVE_MS : r.id === w.me._id || !!online?.has(r.id),
    }))
    .sort(
      (a, b) =>
        Number(b.live) - Number(a.live) ||
        (a.kind === b.kind ? 0 : a.kind === 'human' ? -1 : 1) ||
        (b.lastSeen ?? 0) - (a.lastSeen ?? 0) ||
        a.name.localeCompare(b.name),
    );
}

/** The faces of who is live in the project, for its header. */
function LiveNow({ people }: { people: Person[] }) {
  const live = people.filter((p) => p.live);
  if (!live.length) return null;
  const shown = live.slice(0, 5);
  return (
    <a href="#project-people" className="mr-1 hidden items-center gap-2 sm:flex" aria-label={`${live.length} online: ${live.map((p) => p.name).join(', ')}`} title={live.map((p) => p.name).join(', ')}>
      <span className="flex">
        {shown.map((p) => (
          <span key={p.id} className="-ml-1.5 rounded-full ring-2 ring-background first:ml-0">
            <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size={22} />
          </span>
        ))}
      </span>
      <span className="text-xs text-muted-foreground">{live.length} online</span>
    </a>
  );
}

/** Who can reach the project: people, then agents, each a section that folds away. Agents
 *  start folded (a workspace collects many) and, opened, show the live ones first. */
function PeopleRoom({ people }: { people: Person[] }) {
  const w = useWorkspace();
  const humans = people.filter((p) => p.kind === 'human');
  const agents = people.filter((p) => p.kind === 'agent');
  const manage = isAdmin(w) ? (
    <Button variant="ghost" size="sm" render={<Link to={`/w/${w.workspace._id}/settings/members`} />}>
      <span className="hidden sm:inline">Manage access</span>
      <span className="sm:hidden">Access</span>
    </Button>
  ) : undefined;
  return (
    <div id="project-people" className="grid scroll-mt-16 gap-6">
      <PeopleSection id="people" icon={Users} label="People" rows={humans} liveWord="online" defaultOpen action={manage} />
      {agents.length > 0 && <PeopleSection id="agents" icon={Bot} label="Agents" rows={agents} liveWord="live" defaultOpen={false} />}
    </div>
  );
}

function remembered(key: string, fallback: boolean) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function PeopleSection({
  id,
  icon: Icon,
  label,
  rows,
  liveWord,
  defaultOpen,
  action,
}: {
  id: string;
  icon: typeof Users;
  label: string;
  rows: Person[];
  liveWord: string;
  defaultOpen: boolean;
  action?: React.ReactNode;
}) {
  const key = `atlas.overview.${id}.open`;
  const [open, setOpen] = useState(() => remembered(key, defaultOpen));
  const [all, setAll] = useState(false);
  const live = rows.filter((p) => p.live);
  // Long lists show who is live and fold the rest behind "Show N offline".
  const folded = rows.length > 8 && !all;
  const shown = folded ? live : rows;
  const toggle = () => {
    setOpen(!open);
    try {
      localStorage.setItem(key, open ? '0' : '1');
    } catch {
      /* remembering is a nicety */
    }
  };
  const listId = `project-${id}-list`;
  return (
    // A container, so the header's summary follows the card's width: the overview often puts it in a narrow column.
    <Card render={<section />} className={`project-${id} @container flex min-w-0 flex-col`} aria-label={label}>
      <div className="flex h-10 shrink-0 items-center gap-1 pr-2">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={listId}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-xl pl-4 text-left text-sm transition-colors hover:bg-muted/60"
        >
          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="font-semibold tracking-tight">{label}</span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">
            <span className="hidden @md:inline">
              {live.length} {liveWord} · {rows.length} with access
            </span>
            <span className="@md:hidden">
              {live.length} of {rows.length} {liveWord}
            </span>
          </span>
          {!open && live.length > 0 && (
            <span className="hidden shrink-0 @md:flex" aria-hidden>
              {live.slice(0, 6).map((p) => (
                <span key={p.id} className="-ml-1.5 rounded-full ring-2 ring-card first:ml-1">
                  <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size={20} />
                </span>
              ))}
            </span>
          )}
          <ChevronDown className={cn('ml-auto size-4 shrink-0 text-muted-foreground transition-transform', !open && '-rotate-90')} aria-hidden />
        </button>
        {action}
      </div>
      {open && (
        <div id={listId} className="@container px-2 pb-2">
          {shown.length > 0 ? (
            // Two columns only when the card itself is wide: the overview often puts it in a narrow column.
            <ul className="grid gap-x-2 @xl:grid-cols-2">
              {shown.map((p) => (
                <PersonRow key={p.id} p={p} />
              ))}
            </ul>
          ) : (
            <p className="px-2 py-3 text-base text-muted-foreground">None {liveWord} right now.</p>
          )}
          {rows.length > 8 && rows.length > live.length && (
            <button type="button" onClick={() => setAll(!all)} className="mx-2 mt-1 mb-1 text-base font-medium text-primary hover:underline">
              {all ? 'Show only ' + liveWord : `Show ${rows.length - live.length} offline`}
            </button>
          )}
        </div>
      )}
    </Card>
  );
}

function PersonRow({ p }: { p: Person }) {
  const w = useWorkspace();
  const status = p.live
    ? p.kind === 'agent' && p.doing
      ? p.doing
      : 'Online now'
    : p.kind === 'agent'
      ? p.lastSeen
        ? `Seen ${formatDistanceToNowStrict(p.lastSeen, { addSuffix: true })}`
        : 'Never connected'
      : 'Offline';
  const reach = p.via === 'admin' ? ROLE_LABELS[p.role] : p.via === 'project' ? 'This project only' : 'Whole workspace';
  const preset = p.perms && p.via !== 'admin' ? (PRESETS.find((x) => x.key === presetOf(p.perms!))?.label ?? 'Custom access') : undefined;
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-2">
      <span className="relative shrink-0">
        <Avatar name={p.name} url={p.avatarUrl} agent={p.kind === 'agent'} size={30} />
        <span className={cn('absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card', p.live ? 'bg-success-fg' : 'bg-muted-foreground/35')} aria-hidden />
      </span>
      <div className="min-w-16 flex-1">
        <p className="truncate text-base font-medium">
          {p.name}
          {p.id === w.me._id && <span className="font-normal text-muted-foreground"> (you)</span>}
        </p>
        <p className={cn('truncate text-xs', p.live ? 'text-success-fg' : 'text-muted-foreground')}>
          <span className="sr-only">{p.live ? 'Online. ' : 'Not online. '}</span>
          {status}
        </p>
      </div>
      {/* The name comes first: access gives way and truncates before it does. */}
      <span className="max-w-[45%] min-w-0 text-right text-xs text-muted-foreground">
        <span className="block truncate">{reach}</span>
        {preset && <span className="block truncate">{preset}</span>}
      </span>
    </li>
  );
}

const KIND_LABEL = { channel: ['channel', 'channels'], issue: ['issue', 'issues'], doc: ['doc', 'docs'], database: ['database', 'databases'], board: ['board', 'boards'] } as const;

/** The project's top folders, each with what is inside it (its own folders included). */
function FoldersRoom({ projectId, base }: { projectId: Id<'projects'>; base: string }) {
  const tree = useFolders(projectId);
  const canOrganise = useCanOrganise(projectId);
  const contents = useQuery(api.folders.contents, tree.folders.length ? { projectId } : 'skip');
  const [adding, setAdding] = useState(false);
  const top = tree.children();
  if (!top.length && !canOrganise) return null;
  const summary = (id: Id<'folders'>) => {
    const inside = tree.within(id);
    const rows = (contents ?? []).filter((i) => inside.has(i.folderId));
    const parts = (['channel', 'issue', 'doc', 'database', 'board'] as const)
      .map((k) => [k, rows.filter((r) => r.kind === k).length] as const)
      .filter(([, n]) => n)
      .map(([k, n]) => `${n} ${KIND_LABEL[k][n === 1 ? 0 : 1]}`);
    if (inside.size > 1) parts.unshift(`${inside.size - 1} folder${inside.size === 2 ? '' : 's'}`);
    return parts.join(' · ') || 'Empty';
  };
  return (
    <section className="project-folders" aria-label="Folders">
      {/* Inset like a card's header, so "Folders" lines up with "Activity" above it, and "New folder" with "All knowledge". */}
      <div className="mb-2 flex h-7 items-center gap-2 px-4">
        <h2 className="text-sm font-semibold tracking-tight">Folders</h2>
        {canOrganise && (
          <Button variant="ghost" size="xs" className="-mr-2 ml-auto text-muted-foreground" aria-haspopup="dialog" onClick={() => setAdding(true)}>
            <FolderPlus /> New folder
          </Button>
        )}
      </div>
      {!top.length ? (
        <p className="px-4 text-base text-muted-foreground">Group this project's channels, issues, docs and boards, say Marketing or Admin. Folders can nest, and an admin can restrict one to chosen people.</p>
      ) : (
        // One column is minmax(0, 1fr), as the wider ones are: an implicit column grew to a long name and ran off a phone.
        <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {top.map((f) => (
            <li key={f._id}>
              <Card render={<Link to={`${base}/f/${f._id}`} />} className="project-folder flex min-h-14 items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted">
                <FolderIcon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-base font-medium"><span className="truncate">{f.name}</span>{f.restrictedTo && <FolderLock own />}</span>
                  <span className="block truncate text-xs text-muted-foreground">{contents === undefined ? '…' : summary(f._id)}</span>
                </span>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {adding && <FolderNameDialog projectId={projectId} onClose={() => setAdding(false)} />}
    </section>
  );
}

function Coming() {
  const { projectId } = useParams();
  const w = useWorkspace();
  return (
    <>
      <PageHeader trail={[homeCrumb(w, projectId), { label: 'Coming next' }]} />
      <Empty title="Being built">This part of the project lands in the next step.</Empty>
    </>
  );
}
