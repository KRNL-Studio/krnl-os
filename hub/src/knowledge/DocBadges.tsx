import { useState } from 'react';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { templates } from './templates';
import { shownStatus, type DocStatus } from '../../shared/knowledgeStatus';

/** Status is one pill with its own hue, the same shape as every other status in Atlas. */
const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  draft: { label: 'Draft', tone: 'backlog' },
  in_review: { label: 'In review', tone: 'review' },
  approved: { label: 'Approved', tone: 'done' },
  superseded: { label: 'Superseded', tone: 'todo' },
  review_overdue: { label: 'Review overdue', tone: 'blocked' },
};

/** An approval past its review date shows as overdue rather than approved. */
export function DocStatusBadge({
  status = 'draft',
  archived,
  reviewDueAt,
}: {
  status?: string;
  archived?: boolean;
  reviewDueAt?: number;
}) {
  const [now] = useState(Date.now);
  if (archived) return <Badge tone="neutral">Archived</Badge>;
  const shown = status in STATUS ? shownStatus({ status: status as DocStatus, reviewDueAt }, now) : status;
  const item = STATUS[shown] ?? { label: shown.replace(/_/g, ' '), tone: 'neutral' as const };
  return <Badge tone={item.tone}>{item.label}</Badge>;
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
