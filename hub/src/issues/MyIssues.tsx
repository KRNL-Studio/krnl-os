import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { useNavigate, useParams } from 'react-router';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { branchName } from '../../shared/branchName';
import { Empty } from '@/components/ui/empty';
import { useIsMobile } from '@/hooks/use-mobile';
import { copyText } from '@/lib/clipboard';
import { errorText } from '@/lib/errors';
import { whenIdle } from '@/lib/idle';
import { prefetchIssue } from '@/lib/prefetch';
import { useArrived } from '@/lib/useArrived';
import { useSkeletonDelay } from '@/shell/QueryState';
import { atLeast, useWorkspace } from '@/shell/workspace';
import { useScene } from '@/world/useScene';
import { IssueList, type Act, type IssueListHandle, type ListIssue } from './IssueList';
import { Waiting } from './IssueWait';
import { IssueSheet } from './IssueSheet';
import { LIST_ORDER, byStatus, type Status } from './meta';
import { useUpdateIssue } from './optimistic';
import { issueMenu } from './rowMenu';

/** Rows grouped by status, open work first; inside a group, the nearest due date, then the highest priority. */
export function groupMine<R extends Pick<ListIssue, 'issue'>>(rows: readonly R[]): { status: Status; rows: R[] }[] {
  const by = byStatus(rows);
  return LIST_ORDER.flatMap((status) => {
    const own = by.get(status);
    if (!own) return [];
    own.sort(
      (a, b) =>
        (a.issue.dueDate ?? '9999').localeCompare(b.issue.dueDate ?? '9999') ||
        (a.issue.priority || 9) - (b.issue.priority || 9),
    );
    return [{ status, rows: own }];
  });
}

/** Every issue assigned to the viewer, across projects: the project's list, with the project in place of the person. */
export function MyIssues() {
  const w = useWorkspace();
  const phone = useIsMobile();
  const navigate = useNavigate();
  const { projectId, issueId } = useParams();
  const Heading = issueId ? 'h2' : 'h1';
  const base = `/w/${w.workspace._id}`;
  const data = useArrived(useQuery(api.issues.mine, { workspaceId: w.workspace._id }));
  const [folded, setFolded] = useState<Partial<Record<Status, boolean>>>({ done: true, canceled: true });
  const list = useRef<IssueListHandle>(null);
  useEffect(() => whenIdle(prefetchIssue), []);

  const groups = useMemo(
    () =>
      groupMine<ListIssue>(data ?? []).map((g) => ({
        ...g,
        count: g.rows.length.toLocaleString(),
        folded: !!folded[g.status] && !g.rows.some((r) => r.issue._id === issueId),
      })),
    [data, folded, issueId],
  );
  const order = useMemo(() => groups.flatMap((g) => (g.folded ? [] : g.rows)), [groups]);
  const at = issueId ? order.findIndex((r) => r.issue._id === issueId) : -1;

  const update = useUpdateIssue();
  const act = useCallback<Act>(
    (id, patch) => void update({ issueId: id, ...patch }).catch((e) => toast.error(errorText(e))),
    [update],
  );
  const canEdit = (r: ListIssue) => {
    const entry = w.projects.find((p) => p.project._id === r.issue.projectId);
    return !!entry && atLeast(entry.perms.issues, 'edit');
  };
  const link = (r: ListIssue) => `${base}/p/${r.issue.projectId}/issues/${r.issue._id}`;
  const go = (r?: ListIssue) => r && void navigate(`${base}/my-issues/${r.issue.projectId}/${r.issue._id}`);
  const find = (id: string): ListIssue | undefined => data?.find((r) => r.issue._id === id);
  const close = useCallback(() => void navigate(`${base}/my-issues`), [navigate, base]);
  const menuFor = (r: ListIssue) => {
    const id = r.issue._id;
    const edit = canEdit(r);
    const copy = (text: string, done: string) => void copyText(text).then((ok) => ok && toast.success(done));
    return issueMenu(r.issue, {
      setStatus: edit ? (status) => act(id, { status }) : undefined,
      setPriority: edit ? (priority) => act(id, { priority }) : undefined,
      unassign: edit ? () => act(id, { assigneeId: null }) : undefined,
      keys: !phone,
      copyLink: () => copy(window.location.origin + link(r), 'Link copied'),
      copyBranch: () => copy(branchName(r.key, r.issue.title), 'Branch name copied'),
    });
  };
  const was = useRef<string>(undefined);
  const ready = !!data;
  useLayoutEffect(() => {
    if (!ready) return;
    if (issueId) list.current?.show(issueId, false);
    else if (was.current) list.current?.show(was.current, true);
    was.current = issueId;
  }, [issueId, ready]);

  useScene({ art: data?.length === 0 });
  const loading = useSkeletonDelay(!data);
  return (
    <div className="issues">
      <div className="issues-page" inert={phone && !!issueId}>
        <header className="issues-head">
          <Heading>My issues</Heading>
        </header>
        {!data ? (
          loading && <Waiting />
        ) : !data.length ? (
          <Empty page line="Issues assigned to you across all projects appear here." action={{ label: 'Browse projects', href: `${base}/projects` }} />
        ) : (
          <IssueList
            ref={list}
            label="My issues"
            groups={groups}
            order={order}
            href={link}
            onOpen={go}
            openId={issueId}
            canEdit={canEdit}
            act={act}
            menuFor={menuFor}
            onToggle={(status) => setFolded((f) => ({ ...f, [status]: !groups.find((g) => g.status === status)?.folded }))}
          />
        )}
      </div>
      <IssueSheet
        issueId={issueId}
        projectId={projectId}
        find={find}
        prev={order[at - 1]?.issue._id}
        next={at < 0 ? undefined : order[at + 1]?.issue._id}
        onGo={(id) => go(find(id))}
        onClose={close}
      />
    </div>
  );
}
