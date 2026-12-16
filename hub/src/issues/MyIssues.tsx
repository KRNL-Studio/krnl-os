import { useState } from 'react';
import { useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { Empty } from '@/components/ui/empty';
import { List, ListGroup, ListRow } from '@/components/ui/list-row';
import { ListSkeleton } from '@/components/ui/skeleton';
import { PageBody, PageHeader } from '@/shell/PageHeader';
import { QueryState } from '@/shell/QueryState';
import { markColour } from '@/shell/projectColour';
import { useWorkspace } from '@/shell/workspace';
import { useIsMobile } from '@/hooks/use-mobile';
import { IssueKey } from './IssueKey';
import { KEY_COLUMN, keyChars } from './keyColumn';
import { DueLabel, PriorityIcon, STATUS, STATUSES, StatusIcon, isClosed, type Status } from './meta';

type Row = FunctionReturnType<typeof api.issues.mine>[number];

/** Open work furthest along first, then done, then cancelled. */
const MINE_ORDER: Status[] = [...STATUSES.filter((s) => !isClosed(s)).reverse(), 'done', 'canceled'];

/** Rows grouped by status, open work first; inside a group, the nearest due date, then the highest priority. */
export function groupMine(rows: Row[]): { status: Status; rows: Row[] }[] {
  const order = MINE_ORDER;
  return order
    .map((status) => ({
      status,
      rows: rows
        .filter((r) => r.issue.status === status)
        .sort(
          (a, b) =>
            (a.issue.dueDate ?? '9999').localeCompare(b.issue.dueDate ?? '9999') ||
            (a.issue.priority || 9) - (b.issue.priority || 9),
        ),
    }))
    .filter((g) => g.rows.length > 0);
}

/** The key's column is as wide as the longest key (IssueKey.tsx); the skeleton keeps the 56 px it is at least. */
const COLUMNS = ['24px', KEY_COLUMN, '24px'];
const PHONE_COLUMNS = [KEY_COLUMN];
const SKELETON_COLUMNS = ['24px', '56px', '24px'];
const SKELETON_PHONE_COLUMNS = ['56px'];
/** Wide enough for "Overdue · 12 Dec". */
const TRAIL = ['112px'];

/** Every issue assigned to the viewer, across projects (spec 7, My issues): a `list` column, grouped by status. */
export function MyIssues() {
  const w = useWorkspace();
  const mobile = useIsMobile();
  const rows = useQuery(api.issues.mine, { workspaceId: w.workspace._id });
  const [collapsed, setCollapsed] = useState<Partial<Record<Status, boolean>>>({ done: true, canceled: true });
  const chars = keyChars((rows ?? []).map((r) => r.key));
  return (
    <div className="flex min-h-(--shell-h) flex-col">
      <PageHeader trail={[{ label: 'My issues' }]} />
      <QueryState
        data={rows}
        skeleton={
          <PageBody width="list">
            <ListSkeleton
              group
              columns={mobile ? SKELETON_PHONE_COLUMNS : SKELETON_COLUMNS}
              trailingColumns={TRAIL}
              rows={10}
            />
          </PageBody>
        }
        empty={<Empty line="Nothing assigned to you" />}
      >
        {(data) => (
          <PageBody width="list">
            <List aria-label="My issues" columns={mobile ? PHONE_COLUMNS : COLUMNS} trailingColumns={TRAIL}>
              {groupMine(data).flatMap((g) => [
                <ListGroup
                  key={`g-${g.status}`}
                  label={STATUS[g.status].label}
                  count={g.rows.length}
                  icon={<StatusIcon status={g.status} />}
                  collapsible
                  collapsed={!!collapsed[g.status]}
                  onCollapsedChange={(v) => setCollapsed((c) => ({ ...c, [g.status]: v }))}
                />,
                ...(collapsed[g.status]
                  ? []
                  : g.rows.map((r) => (
                      <ListRow
                        key={r.issue._id}
                        href={`/w/${w.workspace._id}/p/${r.project._id}/issues/${r.issue._id}`}
                        title={r.issue.title}
                        lead={
                          mobile
                            ? [<IssueKey k={r.key} chars={chars} />]
                            : [
                                <PriorityIcon priority={r.issue.priority} />,
                                <IssueKey k={r.key} chars={chars} />,
                                <StatusIcon status={r.issue.status} />,
                              ]
                        }
                        meta={
                          // On a phone the key already says which project: the title keeps the width.
                          !mobile && (
                            <span className="inline-flex min-w-0 items-center gap-1.5">
                              <CrumbMark colour={markColour(r.project.color)} />
                              <span className="truncate">{r.project.name}</span>
                            </span>
                          )
                        }
                        trailing={
                          // A phone row with no due date keeps no empty 112 px for one: the title has the room, as
                          // in the issues list. On a computer the column stays, so the rows' ends line up.
                          r.issue.dueDate
                            ? [<DueLabel date={r.issue.dueDate} status={r.issue.status} />]
                            : mobile
                              ? undefined
                              : [null]
                        }
                      />
                    ))),
              ])}
            </List>
          </PageBody>
        )}
      </QueryState>
    </div>
  );
}
