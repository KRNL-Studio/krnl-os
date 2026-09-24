import { lazy, Suspense, useState } from 'react';
import { Link, Navigate, Route, Routes, useParams } from 'react-router';
import { ArrowRight, CircleDot, FileText, Hash, UserPlus, Waypoints } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ProjectChat } from '@/chat/ChatPage';
import { IssuesPage } from '@/issues/IssuesPage';
import { IssueDetail } from '@/issues/IssueDetail';
import { DocsPage } from '@/docs/DocsPage';
import { BoardsPage } from '@/boards/BoardsPage';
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
  const areas = [
    { to: 'chat', icon: Hash, label: 'Chat', hint: 'Talk with the team and agents', show: perms.chat !== 'none' },
    { to: 'issues', icon: CircleDot, label: 'Issues', hint: 'What needs doing, and who has it', show: perms.issues !== 'none' },
    { to: 'docs', icon: FileText, label: 'Docs', hint: 'Specs, briefs, scripts, notes', show: perms.docs !== 'none' },
    { to: 'boards', icon: Waypoints, label: 'Boards', hint: 'Canvases to think and present on', show: perms.boards !== 'none' },
  ];
  return (
    <>
      <PageHeader title={project.name}>
        {isAdmin(w) && (
          <Button variant="outline" size="sm" onClick={() => setInvite(true)}>
            <UserPlus /> Invite
          </Button>
        )}
      </PageHeader>
      <div className="animate-rise mx-auto w-full max-w-4xl px-4 py-10 sm:px-6">
        <div className="flex items-center gap-4">
          <span className="flex size-12 items-center justify-center rounded-xl text-xl font-semibold text-white shadow-[inset_0_1px_0_rgb(255_255_255/0.25),0_4px_14px_-4px_rgb(0_0_0/0.3)]" style={{ background: `linear-gradient(155deg, color-mix(in oklch, ${project.color}, white 20%), ${project.color})` }} aria-hidden>
            {project.name[0]}
          </span>
          <div>
            <h2 className="text-2xl font-semibold tracking-[-0.02em]">{project.name}</h2>
            <p className="mt-0.5 text-sm text-muted-foreground">{project.description || `Issues are ${project.key}-1, ${project.key}-2 and so on.`}</p>
          </div>
        </div>
        <div className="mt-10 grid gap-3 sm:grid-cols-2">
          {areas
            .filter((a) => a.show)
            .map((a) => (
              <Link key={a.to} to={`${base}/${a.to}`} className="group rounded-xl bg-card p-4 shadow-raised transition-[transform,box-shadow] duration-200 hover:-translate-y-0.5">
                <span className="flex size-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <a.icon className="size-[18px]" aria-hidden />
                </span>
                <p className="mt-4 flex items-center gap-1.5 font-medium tracking-tight">
                  {a.label}
                  <ArrowRight className="size-3.5 -translate-x-1 opacity-0 transition-all group-hover:translate-x-0 group-hover:opacity-60" aria-hidden />
                </p>
                <p className="text-sm text-muted-foreground">{a.hint}</p>
              </Link>
            ))}
        </div>
      </div>
      <InviteDialog open={invite} onOpenChange={setInvite} projectId={project._id} />
    </>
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
