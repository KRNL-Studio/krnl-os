import { useState } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { templates } from './templates';
import { shownStatus, type DocStatus } from '../../shared/knowledgeStatus';

const LABEL: Record<string, string> = {
  draft: 'Draft',
  in_review: 'In review',
  approved: 'Approved',
  superseded: 'Superseded',
  review_overdue: 'Review overdue',
};

/** Status on the page itself: one soft pill with its own hue (spec 2.5 allows it for a record's own status). */
const TONE: Record<string, BadgeTone> = {
  draft: 'backlog',
  in_review: 'review',
  approved: 'done',
  superseded: 'todo',
  review_overdue: 'blocked',
};

/** The status a page shows: an approval past its review date shows as overdue, and archived wins over both. */
export function useShownStatus(status = 'draft', archived?: boolean, reviewDueAt?: number): string {
  const [now] = useState(Date.now);
  if (archived) return 'archived';
  return status in LABEL ? shownStatus({ status: status as DocStatus, reviewDueAt }, now) : status;
}

const labelOf = (shown: string) => (shown === 'archived' ? 'Archived' : (LABEL[shown] ?? shown.replace(/_/g, ' ')));

/** An approval past its review date shows as overdue rather than approved. */
export function DocStatusBadge({ status = 'draft', archived, reviewDueAt }: { status?: string; archived?: boolean; reviewDueAt?: number }) {
  const shown = useShownStatus(status, archived, reviewDueAt);
  return <Badge tone={shown === 'archived' ? 'neutral' : (TONE[shown] ?? 'neutral')}>{labelOf(shown)}</Badge>;
}

/**
 * Status in a list row (spec 7, Knowledge list): a quiet outline badge, and nothing at all for a draft, which is what
 * most pages are. So a row says something only when its status is news.
 */
export function DocStatusTag({ status = 'draft', archived, reviewDueAt }: { status?: string; archived?: boolean; reviewDueAt?: number }) {
  const shown = useShownStatus(status, archived, reviewDueAt);
  if (shown === 'draft') return null;
  return (
    <Badge tone="neutral" variant="outline" data-status={shown} className="shrink-0">
      {labelOf(shown)}
    </Badge>
  );
}

/** The page's type: a neutral outline tag, so it never competes with status. */
export function DocTypeTag({ docType }: { docType?: string }) {
  const label = (templates as Record<string, { label: string }>)[docType ?? 'note']?.label ?? 'Note';
  return (
    <Badge tone="neutral" variant="outline">
      {label}
    </Badge>
  );
}
