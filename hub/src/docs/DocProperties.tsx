import { useState } from 'react';
import { useMutation } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { ChevronDown } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc } from '../../convex/_generated/dataModel';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { errorText } from '@/lib/errors';
import { templates, statuses } from '@/knowledge/templates';

type Status = NonNullable<Doc<'docs'>['status']>;
type DocType = keyof typeof templates;

/** Which status can follow which. A page that is approved can be superseded; a superseded page only goes back to draft. */
const transitions: Record<Status, readonly Status[]> = {
  draft: ['draft', 'in_review'],
  in_review: ['draft', 'in_review', 'approved'],
  approved: ['approved', 'draft', 'superseded'],
  superseded: ['superseded', 'draft'],
};

const STATUS_LABEL: Record<Status, string> = {
  draft: 'Draft',
  in_review: 'In review',
  approved: 'Approved',
  superseded: 'Superseded',
};

/** The tone of each approval state: draft is quiet, review is the accent, approved is green. */
const STATUS_TONE: Record<Status, BadgeTone> = {
  draft: 'backlog',
  in_review: 'review',
  approved: 'done',
  superseded: 'info',
};

export function StatusBadge({ status }: { status: Status }) {
  return (
    <Badge
      tone={STATUS_TONE[status]}
      data-status={status}
      className={status === 'superseded' ? 'line-through decoration-1' : undefined}
    >
      {STATUS_LABEL[status]}
    </Badge>
  );
}

const triggerClass =
  'inline-flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 -mx-1.5 text-sm text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60 max-sm:h-10 max-sm:px-2.5';

/**
 * Type, status, owner, tags and updated time, in one quiet row under the title. Type, status
 * and tags are edited in place; each change saves on its own.
 */
export function DocProperties({
  doc,
  canEdit,
  ownerName,
  onSettings,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  ownerName?: string;
  /** Opens the settings sheet at a field the page cannot set inline (a successor, a review date). */
  onSettings: (field: 'successor' | 'review') => void;
}) {
  const metadata = useMutation(api.knowledge.updateMetadata);
  const [busy, setBusy] = useState(false);
  const [now] = useState(Date.now);
  const status: Status = doc.status ?? 'draft';
  const docType: DocType = doc.docType ?? 'note';
  const save = async (patch: Partial<Parameters<typeof metadata>[0]>, message?: string) => {
    setBusy(true);
    try {
      // The details version this row was rendered from: a save that raced another editor's is refused.
      await metadata({ docId: doc._id, expectedMetadataVersion: doc.metadataVersion ?? 0, ...patch });
      if (message) toast.success(message);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const chooseStatus = (next: Status) => {
    if (next === status) return;
    if (next === 'superseded' && !doc.supersededBy) {
      toast('Choose the page that replaces this one first.');
      onSettings('successor');
      return;
    }
    void save({ status: next, expectedRevision: doc.revision ?? 0 }, `Status set to ${STATUS_LABEL[next]}`);
  };
  const reviewDue = doc.reviewDueAt;
  const overdue = reviewDue !== undefined && reviewDue < now;
  return (
    <div
      role="group"
      aria-label="Page properties"
      className="flex items-center gap-x-5 gap-y-2 overflow-x-auto border-y py-2.5 text-sm no-scrollbar max-sm:gap-x-4 sm:flex-wrap"
    >
      <Field label="Type">
        {canEdit ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<button type="button" className={triggerClass} disabled={busy} />}>
              {templates[docType].label}
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-40">
              <DropdownMenuRadioGroup
                value={docType}
                onValueChange={(value) => {
                  if (value !== docType) void save({ docType: value as DocType }, 'Type changed');
                }}
              >
                {(Object.keys(templates) as DocType[]).map((key) => (
                  <DropdownMenuRadioItem key={key} value={key}>
                    {templates[key].label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="text-foreground">{templates[docType].label}</span>
        )}
      </Field>
      <Field label="Status">
        {canEdit ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<button type="button" className={triggerClass} disabled={busy} />}>
              <StatusBadge status={status} />
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-48">
              <DropdownMenuRadioGroup value={status} onValueChange={(value) => chooseStatus(value as Status)}>
                {statuses.map((option) => (
                  <DropdownMenuRadioItem key={option} value={option} disabled={!transitions[status].includes(option)}>
                    <StatusBadge status={option} />
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span>
            <StatusBadge status={status} />
          </span>
        )}
      </Field>
      {ownerName && (
        <Field label="Owner">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <span
              aria-hidden
              className="grid size-[18px] place-items-center rounded-full bg-ink-200 text-[9px] leading-none font-semibold text-ink-800"
            >
              {ownerName.slice(0, 1).toUpperCase()}
            </span>
            {ownerName}
          </span>
        </Field>
      )}
      <Field label="Tags">
        <TagsEditor doc={doc} canEdit={canEdit} onSave={(tags) => save({ tags }, 'Tags saved')} busy={busy} />
      </Field>
      {reviewDue !== undefined && (
        <Field label="Review">
          <button
            type="button"
            onClick={() => onSettings('review')}
            className={`${triggerClass} ${overdue ? 'text-status-blocked-fg' : ''}`}
            aria-label={`Review by ${new Date(reviewDue).toLocaleDateString()}. Open settings`}
          >
            {overdue ? 'Overdue · ' : ''}
            {new Date(reviewDue).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}
          </button>
        </Field>
      )}
      <Field label="Updated">
        <span className="text-muted-foreground" title={new Date(doc.updatedAt).toLocaleString()}>
          {formatDistanceToNowStrict(doc.updatedAt, { addSuffix: true })}
        </span>
      </Field>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

function TagsEditor({
  doc,
  canEdit,
  busy,
  onSave,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  busy: boolean;
  onSave: (tags: string[]) => Promise<void>;
}) {
  const tags = doc.tags ?? [];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const commit = async () => {
    const next = [
      ...new Set(
        draft
          .split(',')
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ];
    setOpen(false);
    if (next.join('\u0000') !== tags.join('\u0000')) await onSave(next);
  };
  const list = (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {tags.length ? (
        tags.map((tag) => (
          <Badge key={tag} variant="outline" tone="neutral" className="max-w-40 truncate">
            {tag}
          </Badge>
        ))
      ) : (
        <span className="text-muted-foreground">{canEdit ? 'Add tags' : 'None'}</span>
      )}
    </span>
  );
  if (!canEdit) return <span className="flex min-w-0 flex-wrap gap-1">{list}</span>;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(tags.join(', '));
        else void commit();
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={<button type="button" className={`${triggerClass} max-w-[16rem] min-w-0`} disabled={busy} />}
      >
        {list}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 gap-2 p-3">
        <label className="grid gap-1.5 text-sm font-medium">
          Tags
          <Input
            autoFocus
            value={draft}
            placeholder="Comma-separated tags"
            aria-describedby="doc-tags-hint"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void commit();
              }
            }}
            className="font-normal"
          />
        </label>
        <p id="doc-tags-hint" className="text-xs text-muted-foreground">
          Separate tags with commas. Press Enter to save.
        </p>
      </PopoverContent>
    </Popover>
  );
}
