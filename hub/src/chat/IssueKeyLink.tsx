import { Link } from 'react-router';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { STATUS, STATUSES, StatusIcon, type Status } from '@/issues/meta';
import type { IssueRef } from './issueKeys';

const statusOf = (s: string): Status | null => ((STATUSES as readonly string[]).includes(s) ? (s as Status) : null);

/** A key that names an issue: a link to it, with its title and status on hover or focus. */
export function IssueKeyLink({ issue, workspaceId }: { issue: IssueRef; workspaceId: string }) {
  const status = statusOf(issue.status);
  const label = status ? STATUS[status].label : issue.status;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            to={`/w/${workspaceId}/p/${issue.projectId}/issues/${issue.issueId}`}
            aria-label={`${issue.key}: ${issue.title} (${label})`}
            className="inline-flex items-baseline gap-0.5 font-medium text-primary underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-current"
            data-issue-key={issue.key}
          />
        }
      >
        {status && <StatusIcon status={status} className="size-3.5 self-center" />}
        {issue.key}
      </TooltipTrigger>
      <TooltipContent>
        <span className="min-w-0">
          {issue.current !== issue.key && <span className="font-medium">{issue.current} </span>}
          {issue.title}
          <span className="opacity-70"> · {label}</span>
        </span>
      </TooltipContent>
    </Tooltip>
  );
}
