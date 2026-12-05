import { Link } from 'react-router';
import { Hint } from '@/components/Hint';
import { STATUS, STATUSES, StatusIcon, type Status } from '@/issues/meta';
import type { IssueRef } from './issueKeys';

const statusOf = (s: string): Status | null => ((STATUSES as readonly string[]).includes(s) ? (s as Status) : null);

/** What the hint says: the key the issue has today if it moved, its title and its status. */
function issueKeyHint(issue: IssueRef, label: string): string {
  return `${issue.current !== issue.key ? `${issue.current} ` : ''}${issue.title} · ${label}`;
}

/**
 * A key that names an issue: a link to it, with its title and status in a Hint on hover or focus (spec 3.12). The
 * key is a machine fact, so it is mono (2.8); the link is ink with a quiet underline, as other links in text are, and
 * the status shows as its glyph (2.5).
 */
export function IssueKeyLink({ issue, workspaceId }: { issue: IssueRef; workspaceId: string }) {
  const status = statusOf(issue.status);
  const label = status ? STATUS[status].label : issue.status;
  return (
    <Hint label={issueKeyHint(issue, label)} side="top">
      <Link
        to={`/w/${workspaceId}/p/${issue.projectId}/issues/${issue.issueId}`}
        aria-label={`${issue.key}: ${issue.title} (${label})`}
        className="inline-flex items-baseline gap-1 font-mono font-medium text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground"
        data-issue-key={issue.key}
      >
        {status && <StatusIcon status={status} className="size-3.5 self-center" />}
        {issue.key}
      </Link>
    </Hint>
  );
}
