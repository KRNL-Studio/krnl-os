import { lazy, Suspense, useEffect, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link, Navigate, Route, Routes, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ArrowRight, Bot, ChevronDown, CircleDot, FileText, Folder as FolderIcon, FolderPlus, Hash, MessageSquare, UserPlus, Users, Waypoints } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import type { FunctionReturnType } from 'convex/server';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Avatar } from '@/shell/Avatar';
import { BoardThumbnail, BoardsPage } from '@/boards/BoardsPage';
import { STATUS, StatusIcon, type Status } from '@/issues/meta';
import { ProjectChat } from '@/chat/ChatPage';
import { IssuesPage } from '@/issues/IssuesPage';
import { IssueDetail } from '@/issues/IssueDetail';
import { DocsPage } from '@/docs/DocsPage';
import { Empty, PageHeader } from '@/shell/PageHeader';
import { InviteDialog } from '@/shell/InviteDialog';
import { useOnline } from '@/shell/presence';
import { PRESETS, presetOf } from '@/shell/access';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { FolderPage } from '@/folders/FolderPage';
import { FolderLock, FolderNameDialog } from '@/folders/FolderUI';
import { useCanOrganise, useFolders } from '@/folders/model';

const RowPage = lazy(() => import('@/databases/RowPage').then((m) => ({ default: m.RowPage })));
const DatabasePage = lazy(() => import('@/databases/DatabasePage').then((m) => ({ default: m.DatabasePage })));
const DocPage = lazy(() => import('@/docs/DocPage').then((m) => ({ default: m.DocPage })));
const BoardRoute = lazy(() => import('@/boards/BoardPage').then((m) => ({ default: m.BoardRoute })));

export function ProjectPage() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId);
  if (!entry) return <Navigate to={`/w/${w.workspace._id}/inbox`} replace />;
  return (
    <Routes>
      <Route index element={<Overview />} />
      <Route path="chat/:channelId?" element={<ProjectChat />} />
      <Route path="issues" element={<IssuesPage />} />
      <Route path="issues/:issueId" element={<IssueDetail />} />
      <Route path="docs" element={<DocsPage />} />
      <Route path="databases/:databaseId/rows/:rowId" element={<Suspense fallback={<PageHeader title="Opening row…" />}><RowPage /></Suspense>} />
      <Route path="databases/:databaseId" element={<Suspense fallback={<PageHeader title="Opening database…" />}><DatabasePage /></Suspense>} />
      <Route path="docs/:docId" element={<Suspense fallback={<PageHeader title="Opening doc…" />}><DocPage /></Suspense>} />
      <Route path="boards" element={<BoardsPage />} />
      <Route path="f/:folderId" element={<FolderPage />} />
      <Route path="boards/:boardId" element={<Suspense fallback={<PageHeader title="Opening board…" />}><BoardRoute /></Suspense>} />
      <Route path="*" element={<Coming />} />
    </Routes>
  );
}

function ProjectCrumb() {
  const { projectId } = useParams();
  const entry = useProject(projectId)!;
  return (
    <span className="flex items-center gap-1.5">
      <span className="size-2.5 rounded-sm" style={{ background: entry.project.color }} aria-hidden />
      {entry.project.name}
    </span>
  );
}

function Overview() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const { project, perms } = useProject(projectId)!;
  const [invite, setInvite] = useState(false);
  const people = usePeople(project._id);
  const base = `/w/${w.workspace._id}/p/${project._id}`;
  const channels = w.channels.filter((c) => c.projectId === project._id);
  return (
    <>
      <PageHeader title={project.name}>
        {people && <LiveNow people={people} />}
        {isAdmin(w) && (
          <Button variant="outline" size="sm" aria-haspopup="dialog" onClick={() => setInvite(true)}>
            <UserPlus /> Invite
          </Button>
        )}
      </PageHeader>
      <div className="animate-rise mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
        <div className="flex items-center gap-4">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-2xl font-display text-2xl font-bold text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.25),0_6px_18px_-6px_rgb(0_0_0/0.35)]" style={{ background: `linear-gradient(155deg, color-mix(in oklch, ${project.color}, white 20%), ${project.color})` }} aria-hidden>
            {project.name[0]}
          </span>
          <div className="min-w-0">
            <h2 className="truncate font-display text-[2rem] leading-tight font-bold tracking-[-0.035em]">{project.name}</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">{project.description || `Issues are ${project.key}-1, ${project.key}-2 and so on.`}</p>
          </div>
        </div>
        <FoldersRoom projectId={project._id} base={base} />
        <div className="project-rooms mt-8 grid gap-3 lg:grid-cols-2">
          {perms.issues !== 'none' && <IssuesRoom projectId={project._id} to={`${base}/issues`} />}
          {perms.chat !== 'none' && <ChatRoom channels={channels} to={`${base}/chat`} />}
          {perms.docs !== 'none' && <DocsRoom projectId={project._id} to={`${base}/docs`} />}
          {perms.boards !== 'none' && <BoardsRoom projectId={project._id} to={`${base}/boards`} />}
        </div>
        {people && <PeopleRoom people={people} />}
      </div>
      <InviteDialog open={invite} onOpenChange={setInvite} projectId={project._id} />
    </>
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
    <div id="project-people" className="mt-3 grid scroll-mt-16 gap-3">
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
    <section className={`project-${id} flex min-w-0 flex-col rounded-2xl bg-card shadow-raised`} aria-label={label}>
      <div className="flex h-12 shrink-0 items-center gap-1 pr-3">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={listId}
          className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-2xl pl-4 text-left transition-colors hover:bg-muted/40"
        >
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Icon className="size-4" aria-hidden />
          </span>
          <span className="font-medium tracking-tight">{label}</span>
          <span className="min-w-0 truncate text-sm text-muted-foreground">
            <span className="hidden sm:inline">
              {live.length} {liveWord} · {rows.length} with access
            </span>
            <span className="sm:hidden">
              {live.length} of {rows.length} {liveWord}
            </span>
          </span>
          {!open && live.length > 0 && (
            <span className="hidden shrink-0 sm:flex" aria-hidden>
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
        <div id={listId} className="px-2 pb-2">
          {shown.length > 0 ? (
            <ul className="grid gap-x-2 sm:grid-cols-2">
              {shown.map((p) => (
                <PersonRow key={p.id} p={p} />
              ))}
            </ul>
          ) : (
            <p className="px-2 py-3 text-sm text-muted-foreground">None {liveWord} right now.</p>
          )}
          {rows.length > 8 && rows.length > live.length && (
            <button type="button" onClick={() => setAll(!all)} className="mx-2 mt-1 mb-1 text-sm font-medium text-primary hover:underline">
              {all ? 'Show only ' + liveWord : `Show ${rows.length - live.length} offline`}
            </button>
          )}
        </div>
      )}
    </section>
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
        <span className={cn('absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card', p.live ? 'bg-emerald-500' : 'bg-muted-foreground/35')} aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">
          {p.name}
          {p.id === w.me._id && <span className="font-normal text-muted-foreground"> (you)</span>}
        </p>
        <p className={cn('truncate text-xs', p.live ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground')}>
          <span className="sr-only">{p.live ? 'Online. ' : 'Not online. '}</span>
          {status}
        </p>
      </div>
      <span className="shrink-0 text-right text-xs text-muted-foreground">
        {reach}
        {preset && <span className="block">{preset}</span>}
      </span>
    </li>
  );
}

const TONE = {
  chat: 'bg-room-chat/12 text-room-chat',
  issues: 'bg-room-issues/12 text-room-issues',
  docs: 'bg-room-docs/12 text-room-docs',
  boards: 'bg-room-boards/15 text-room-boards',
};

/** One room of the project on its overview: a header that opens it, and what is going on inside. */
function Room({ to, icon: Icon, tone, label, meta, children }: { to: string; icon: typeof Hash; tone: keyof typeof TONE; label: string; meta?: string; children: React.ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col rounded-2xl bg-card shadow-raised" aria-label={label}>
      <Link to={to} className="group flex h-12 shrink-0 items-center gap-2.5 rounded-t-2xl px-4 transition-colors hover:bg-muted/40">
        <span className={cn('flex size-7 items-center justify-center rounded-lg', TONE[tone])}>
          <Icon className="size-4" aria-hidden />
        </span>
        <span className="font-medium tracking-tight">{label}</span>
        {meta && <span className="text-sm text-muted-foreground">{meta}</span>}
        <ArrowRight className="ml-auto size-4 text-muted-foreground opacity-50 transition-[transform,opacity] group-hover:translate-x-0.5 group-hover:opacity-100" aria-hidden />
      </Link>
      <div className="flex min-w-0 flex-1 flex-col px-2 pb-2">{children}</div>
    </section>
  );
}

function Quiet({ children, to, cta }: { children: React.ReactNode; to?: string; cta?: string }) {
  return (
    <div className="px-2 py-6 text-center text-sm text-muted-foreground">
      <p>{children}</p>
      {to && cta && (
        <Link to={to} className="mt-2 inline-flex items-center gap-1 font-medium text-primary hover:underline">
          {cta} <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}

const Row = 'project-row flex min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-sm transition-colors hover:bg-muted/60';

function IssuesRoom({ projectId, to }: { projectId: Id<'projects'>; to: string }) {
  const data = useQuery(api.issues.list, { projectId });
  const rows = data?.rows ?? [];
  const count = (s: Status) => rows.filter((r) => r.issue.status === s).length;
  const open = rows.filter((r) => r.issue.status !== 'done' && r.issue.status !== 'canceled');
  const order: Status[] = ['in_progress', 'in_review', 'todo', 'backlog'];
  const top = [...open].sort((a, b) => order.indexOf(a.issue.status) - order.indexOf(b.issue.status)).slice(0, 4);
  return (
    <Room to={to} icon={CircleDot} tone="issues" label="Issues" meta={data ? `${open.length} open` : undefined}>
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !open.length ? (
        <Quiet to={to} cta="Create an issue">Nothing open. New issues land here.</Quiet>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-1.5 px-1 pb-1">
            {(['in_progress', 'in_review', 'todo'] as const).map((s) => (
              <div key={s} className="project-status rounded-xl bg-muted/60 px-3 py-2">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <StatusIcon status={s} className="size-3.5" /> <span className="truncate">{STATUS[s].label}</span>
                </div>
                <div className="mt-0.5 font-display text-xl font-bold tabular-nums">{count(s)}</div>
              </div>
            ))}
          </div>
          <ul>
            {top.map((r) => (
              <li key={r.issue._id}>
                <Link to={`${to}/${r.issue._id}`} className={Row}>
                  <StatusIcon status={r.issue.status} />
                  <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">{r.key}</span>
                  <span className="project-issue-title min-w-0 flex-1 truncate">{r.issue.title}</span>
                  {r.assignee && <Avatar name={r.assignee.name} url={r.assignee.avatarUrl} agent={r.assignee.kind === 'agent'} size={20} />}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </Room>
  );
}

function ChatRoom({ channels, to }: { channels: Doc<'channels'>[]; to: string }) {
  const sorted = [...channels].sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0));
  return (
    <Room to={to} icon={Hash} tone="chat" label="Chat" meta={`${channels.length} channel${channels.length === 1 ? '' : 's'}`}>
      {!sorted.length ? (
        <Quiet>No channels yet.</Quiet>
      ) : (
        <>
        <ul>
          {sorted.slice(0, 5).map((c) => (
            <li key={c._id}>
              <Link to={`${to}/${c._id}`} className={cn(Row, 'items-start')}>
                <Hash className="mt-0.5 size-4 shrink-0 text-room-chat" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{c.name}</span>
                  {c.topic && <span className="block truncate text-muted-foreground">{c.topic}</span>}
                </span>
                {c.lastMessageAt && <span className="shrink-0 text-xs text-muted-foreground">{formatDistanceToNowStrict(c.lastMessageAt, { addSuffix: true })}</span>}
              </Link>
            </li>
          ))}
        </ul>
        <Link to={`${to}/${sorted[0]._id}`} className="mx-1 mt-auto flex h-10 items-center gap-2 rounded-xl px-3 text-sm text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-muted/40 hover:text-foreground">
          <MessageSquare className="size-4" aria-hidden /> Write in #{sorted[0].name}
        </Link>
        </>
      )}
    </Room>
  );
}

function DocsRoom({ projectId, to }: { projectId: Id<'projects'>; to: string }) {
  const w = useWorkspace();
  const data = useQuery(api.docs.list, { workspaceId: w.workspace._id, projectId });
  const docs = data?.docs ?? [];
  return (
    <Room to={to} icon={FileText} tone="docs" label="Docs" meta={data ? `${docs.length}` : undefined}>
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !docs.length ? (
        <Quiet to={to} cta="Write the first doc">No docs yet. Specs, briefs and notes live here.</Quiet>
      ) : (
        <ul>
          {docs.slice(0, 4).map((d) => (
            <li key={d._id}>
              <Link to={`${to}/${d._id}`} className={Row}>
                {d.icon ? <span className="w-4 shrink-0 text-center text-[15px] leading-none" aria-hidden>{d.icon}</span> : <FileText className="size-4 shrink-0 text-room-docs" aria-hidden />}
                <span className="min-w-0 flex-1 truncate">{d.title}</span>
                <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{d.updatedBy.name.split(' ')[0]} · {formatDistanceToNowStrict(d.updatedAt, { addSuffix: true })}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Room>
  );
}

function BoardsRoom({ projectId, to }: { projectId: Id<'projects'>; to: string }) {
  const w = useWorkspace();
  const data = useQuery(api.boards.list, { workspaceId: w.workspace._id, projectId });
  const boards = data?.boards ?? [];
  return (
    <Room to={to} icon={Waypoints} tone="boards" label="Boards" meta={data ? `${boards.length}` : undefined}>
      {data === undefined ? (
        <Quiet>Loading…</Quiet>
      ) : !boards.length ? (
        <Quiet to={to} cta="Draw the first board">No boards yet. Lay a subject out on a canvas.</Quiet>
      ) : (
        <ul className="grid grid-cols-2 gap-1.5 px-1 sm:grid-cols-3">
          {boards.slice(0, 3).map((b, i) => (
            <li key={b._id} className={cn(i === 2 && 'hidden sm:block')}>
              <Link to={`${to}/${b._id}`} className="block rounded-xl p-1.5 transition-colors hover:bg-muted/60">
                <BoardThumbnail cards={b.preview} className="mb-2 h-20" />
                <span className="block truncate px-0.5 text-sm font-medium">{b.name}</span>
                <span className="block px-0.5 text-xs text-muted-foreground">{b.cards} card{b.cards === 1 ? '' : 's'}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Room>
  );
}

const KIND_LABEL = { channel: ['channel', 'channels'], issue: ['issue', 'issues'], doc: ['doc', 'docs'], board: ['board', 'boards'] } as const;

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
    const parts = (['channel', 'issue', 'doc', 'board'] as const)
      .map((k) => [k, rows.filter((r) => r.kind === k).length] as const)
      .filter(([, n]) => n)
      .map(([k, n]) => `${n} ${KIND_LABEL[k][n === 1 ? 0 : 1]}`);
    if (inside.size > 1) parts.unshift(`${inside.size - 1} folder${inside.size === 2 ? '' : 's'}`);
    return parts.join(' · ') || 'Empty';
  };
  return (
    <section className="project-folders mt-8" aria-label="Folders">
      <div className="mb-2 flex items-center gap-2 px-1">
        <h3 className="text-sm font-medium">Folders</h3>
        {canOrganise && (
          <Button variant="ghost" size="xs" className="ml-auto text-muted-foreground" aria-haspopup="dialog" onClick={() => setAdding(true)}>
            <FolderPlus /> New folder
          </Button>
        )}
      </div>
      {!top.length ? (
        <p className="px-1 text-sm text-muted-foreground">Group this project's channels, issues, docs and boards, say Marketing or Admin. Folders can nest, and an admin can restrict one to chosen people.</p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {top.map((f) => (
            <li key={f._id}>
              <Link to={`${base}/f/${f._id}`} className="project-folder flex min-h-14 items-center gap-3 rounded-xl border border-border/70 bg-card px-3 py-2.5 transition-colors hover:bg-muted/50">
                <FolderIcon className="size-5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium"><span className="truncate">{f.name}</span>{f.restrictedTo && <FolderLock own />}</span>
                  <span className="block truncate text-xs text-muted-foreground">{contents === undefined ? '…' : summary(f._id)}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {adding && <FolderNameDialog projectId={projectId} onClose={() => setAdding(false)} />}
    </section>
  );
}

function Coming() {
  return (
    <>
      <PageHeader title="Coming next" crumbs={<ProjectCrumb />} />
      <Empty title="Being built">This part of the project lands in the next step.</Empty>
    </>
  );
}
