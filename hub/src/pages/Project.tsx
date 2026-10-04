import { lazy, Suspense, useState } from 'react';
import { useQuery } from 'convex/react';
import { Link, Navigate, Route, Routes, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ArrowRight, CircleDot, FileText, Hash, MessageSquare, UserPlus, Waypoints } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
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
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';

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
      <Route path="docs/:docId" element={<Suspense fallback={<PageHeader title="Opening doc…" />}><DocPage /></Suspense>} />
      <Route path="boards" element={<BoardsPage />} />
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
  const base = `/w/${w.workspace._id}/p/${project._id}`;
  const channels = w.channels.filter((c) => c.projectId === project._id);
  return (
    <>
      <PageHeader title={project.name}>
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
        <div className="project-rooms mt-8 grid gap-3 lg:grid-cols-2">
          {perms.issues !== 'none' && <IssuesRoom projectId={project._id} to={`${base}/issues`} />}
          {perms.chat !== 'none' && <ChatRoom channels={channels} to={`${base}/chat`} />}
          {perms.docs !== 'none' && <DocsRoom projectId={project._id} to={`${base}/docs`} />}
          {perms.boards !== 'none' && <BoardsRoom projectId={project._id} to={`${base}/boards`} />}
        </div>
      </div>
      <InviteDialog open={invite} onOpenChange={setInvite} projectId={project._id} />
    </>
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

function Coming() {
  return (
    <>
      <PageHeader title="Coming next" crumbs={<ProjectCrumb />} />
      <Empty title="Being built">This part of the project lands in the next step.</Empty>
    </>
  );
}
