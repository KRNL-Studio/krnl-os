import { Badge, type BadgeTone } from '@/components/ui/badge';
import { templates } from './templates';

/** Status is one pill with its own hue, the same shape as every other status in Atlas. */
const STATUS: Record<string, { label: string; tone: BadgeTone }> = {
  draft: { label: 'Draft', tone: 'backlog' },
  in_review: { label: 'In review', tone: 'review' },
  approved: { label: 'Approved', tone: 'done' },
  superseded: { label: 'Superseded', tone: 'todo' },
};

export function DocStatusBadge({ status = 'draft', archived }: { status?: string; archived?: boolean }) {
  if (archived) return <Badge tone="neutral">Archived</Badge>;
  const item = STATUS[status] ?? { label: status.replace(/_/g, ' '), tone: 'neutral' as const };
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
