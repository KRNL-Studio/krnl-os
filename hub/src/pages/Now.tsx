import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from 'convex/react';
import { startOfWeek } from 'date-fns';
import { Plus } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { api, type Doc } from '../../shared/api';
import { askOf, type Run } from '@/agents/model';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/use-mobile';
import { Dots } from '@/issues/Dots';
import { dueWords, type Status } from '@/issues/meta';
import { aiName } from '@/lib/aiName';
import { shortAgo } from '@/lib/dates';
import { NewIssueDialog } from '@/lib/lazyPages';
import { CLOSED_PAGE } from '@/lib/opens';
import { useMinute } from '@/lib/useMinute';
import { Avatar } from '@/shell/Avatar';
import { Description } from '@/shell/ProjectLine';
import { useSkeletonDelay } from '@/shell/QueryState';
import { isAdmin, useProject, useWorkspace } from '@/shell/workspace';
import { subscribeTheme } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { paintAmount } from './amount';
import { Blank } from './Blank';
import './now-page.css';

/* A project's first page, under its poster: the open work, who is at work right now, how the week went, and what was decided. A part
   with nothing in it is left out, except the two that say something by being empty. */

/** Open issues on show. The rest are one tab away. */
const SHOWN = 6;
const FIRST: Status[] = ['in_progress', 'in_review', 'todo', 'triage', 'backlog'];

type Row = NonNullable<ReturnType<typeof useIssues>['rows']>[number];

function useIssues(projectId: Doc<'projects'>['_id'], skip: boolean) {
  const data = useQuery(api.issues.list, skip ? 'skip' : { projectId, closedLimit: CLOSED_PAGE });
  return { rows: skip ? [] : data?.rows, triage: data?.triage ?? 0 };
}

function useDocs({ workspaceId, _id: projectId }: Doc<'projects'>, skip = false) {
  const data = useQuery(api.docs.list, skip ? 'skip' : { workspaceId, projectId });
  return skip ? [] : data?.docs;
}

export function Now() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const { project, perms } = useProject(projectId)!;
  const phone = useIsMobile();
  const plain = usePrintLevel() === 'off';
  const now = useMinute();
  const root = `/w/${w.workspace._id}/p/${project._id}`;
  const { rows, triage } = useIssues(project._id, perms.issues === 'none');
  const running = useRunning(project._id);
  const [adding, setAdding] = useState(false);
  const mayAdd = project.status !== 'archived' && perms.issues === 'edit';
  const open = useMemo(
    () =>
      rows
        ?.filter(({ issue }) => FIRST.includes(issue.status))
        .sort((a, b) => FIRST.indexOf(a.issue.status) - FIRST.indexOf(b.issue.status) || (a.issue.priority || 9) - (b.issue.priority || 9)),
    [rows],
  );
  const since = startOfWeek(now, { weekStartsOn: 1 }).getTime();
  const finished = rows?.filter(({ issue }) => issue.status === 'done' && (issue.completedAt ?? 0) >= since).length ?? 0;
  const late = useSkeletonDelay(!open);
  // The poster shows two lines of what the project is for. All of it is here when that is not enough.
  const told = project.description ?? '';
  const aboutIt = told && (phone || plain || told.length > 130 || told.includes('\n')) && (
    <Part title="About">
      <About project={project} canManage={isAdmin(w) || perms.issues === 'edit'} />
    </Part>
  );
  // It has never had an issue. With no page either there is nothing to show, only ways to start.
  const untouched = mayAdd && project.nextIssueNumber === 1;
  const docs = useDocs(project, perms.docs === 'none' || !untouched);
  if (untouched && docs?.length === 0 && running?.length === 0)
    return (
      <div className="now" data-blank>
        <Blank project={project} root={root} />
        {aboutIt}
      </div>
    );

  return (
    <div className="now" aria-busy={!open || undefined}>
      <div>
        {perms.issues !== 'none' && (
          <Part
            title="Open work"
            action={
              open && open.length > SHOWN ? (
                <Link to={`${root}/issues`}>All {open.length}</Link>
              ) : undefined
            }
          >
            {open ? (
              open.length ? (
                <ul>
                  {open.slice(0, SHOWN).map((row) => (
                    <Issue key={row.issue._id} row={row} to={`${root}/issues/${row.issue._id}`} mine={row.issue.assigneeId === w.me._id} running={running?.some((r) => r.run.issueId === row.issue._id)} now={now} />
                  ))}
                </ul>
              ) : (
                <div className="now-row">
                  {triage ? <Link to={`${root}/issues?status=triage`}>{triage.toLocaleString()} waiting for triage</Link> : <p>Nothing open.</p>}
                  {mayAdd && (
                    <Button variant="secondary" onClick={() => setAdding(true)}>
                      <Plus aria-hidden /> New issue
                    </Button>
                  )}
                </div>
              )
            ) : (
              late && Array.from({ length: SHOWN }, (_, i) => <div key={i} className="now-row now-waiting" aria-hidden />)
            )}
          </Part>
        )}
      </div>
      <div>
        <Part title="Right now">
          {running?.length ? (
            <ul>
              {running.map((r) => (
                <Work key={r.run._id} run={r} base={`/w/${w.workspace._id}`} issue={rows?.find(({ issue }) => issue._id === r.run.issueId)?.issue.title} />
              ))}
            </ul>
          ) : (
            <p className="now-row">{running && 'It’s quiet in here.'}</p>
          )}
        </Part>
        {open && open.length + finished > 0 && (
          <Part title="This week">
            <Amount share={finished / (finished + open.length)} />
            <p className="now-sum">
              {finished} finished, {open.length} open
            </p>
          </Part>
        )}
        {perms.docs !== 'none' && <Written project={project} root={root} now={now} />}
        {aboutIt}
      </div>
      {adding && (
        <Suspense>
          <NewIssueDialog projectId={project._id} open onOpenChange={(o) => !o && setAdding(false)} />
        </Suspense>
      )}
    </div>
  );
}

function Part({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <header>
        <h2>{title}</h2>
        {action}
      </header>
      {children}
    </section>
  );
}

function Issue({ row: { issue, key, assignee }, to, mine, running, now }: { row: Row; to: string; mine: boolean; running?: boolean; now: number }) {
  const due = issue.dueDate ? dueWords(issue.dueDate, false, new Date(now)) : undefined;
  const name = assignee && aiName(assignee.name);
  const who = running && name ? `${name} is on it` : mine ? 'You' : name;
  const end = [who, due?.text].filter(Boolean).join(', ');
  return (
    <li>
      <Link className="now-row" to={to}>
        <Dots status={issue.status} />
        <code>{key}</code>
        <span>{issue.title}</span>
        {end && <small data-late={due?.overdue || undefined}>{end.charAt(0).toUpperCase() + end.slice(1)}</small>}
      </Link>
    </li>
  );
}

/** The AIs at work in this project. */
function useRunning(projectId: string): Run[] | undefined {
  const { workspace } = useWorkspace();
  const runs = useQuery(api.runs.list, { workspaceId: workspace._id });
  return useMemo(() => runs?.filter((r) => r.run.status === 'running' && r.run.projectId === projectId), [runs, projectId]);
}

function Work({ run: { run, agent }, base, issue }: { run: Run; base: string; issue?: string }) {
  return (
    <li>
      <Link className="now-row" to={`${base}/agents?run=${run._id}`}>
        <Avatar name={agent.name} agent size="md" />
        <span>{askOf(run, issue)}</span>
        <small>{aiName(agent.name)}</small>
      </Link>
    </li>
  );
}

/** What was decided, and the pages that changed last. */
function Written({ project, root, now }: { project: Doc<'projects'>; root: string; now: number }) {
  const w = useWorkspace();
  const decided = useQuery(api.decisions.list, { workspaceId: w.workspace._id, projectId: project._id })?.decisions.slice(0, 4);
  const docs = useDocs(project);
  const edits = useMemo(
    () => docs?.filter((d) => d.docType !== 'decision').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 4),
    [docs],
  );
  return (
    <>
      {!!decided?.length && (
        <Part title="Decided">
          <ul>
            {decided.map((d) => (
              <li key={d.id}>
                <Link className="now-row" to={`${root}/decided`}>
                  <span>{d.what}</span>
                  <small>{d.decidedBy === w.me.name ? 'You' : aiName(d.decidedBy)}</small>
                </Link>
              </li>
            ))}
          </ul>
        </Part>
      )}
      {!!edits?.length && (
        <Part title="Latest edits">
          <ul>
            {edits.map((d) => (
              <li key={d._id}>
                <Link className="now-row" to={`${root}/docs/${d._id}`}>
                  <span>{d.title || 'Untitled'}</span>
                  <small>
                    {aiName(d.updatedBy.name)}, {shortAgo(d.updatedAt, now)}
                  </small>
                </Link>
              </li>
            ))}
          </ul>
        </Part>
      )}
    </>
  );
}

function About({ project, canManage }: { project: Doc<'projects'>; canManage: boolean }) {
  const [editing, setEditing] = useState(false);
  return <Description project={project} canManage={canManage} editing={editing} onEditing={setEditing} />;
}

/** How much of the week's work is finished, as dots that thin out, or a plain bar in a theme without art. The words are under it. */
function Amount({ share }: { share: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const plain = usePrintLevel() === 'off';
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    const draw = () => paintAmount(el, share);
    const sizes = new ResizeObserver(draw);
    sizes.observe(el);
    const stop = subscribeTheme(draw);
    return () => {
      sizes.disconnect();
      stop();
    };
  }, [share, plain]);
  if (plain) return <div className="now-bar" style={{ '--share': share } as React.CSSProperties} aria-hidden />;
  return <canvas ref={canvas} className="now-amount" aria-hidden />;
}
