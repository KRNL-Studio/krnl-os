import { useState } from 'react';
import { useQuery } from 'convex/react';
import { formatDistanceToNowStrict } from 'date-fns';
import { ChevronDown, X } from 'lucide-react';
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
import { shownStatus } from '../../shared/knowledgeStatus';
import { composing } from '@/lib/keys';
import { Avatar } from '@/shell/Avatar';
import { useMetadataEditor } from './nativeMetadata';

type Status = NonNullable<Doc<'docs'>['status']>;
type DocType = keyof typeof templates;
type MetadataBase = { version: number; token?: string };

/** Which status can follow which. A page that is approved can be superseded; a superseded page only goes back to draft. */
const transitions: Record<Status, readonly Status[]> = {
  draft: ['draft', 'in_review'],
  in_review: ['draft', 'in_review', 'approved'],
  approved: ['approved', 'draft', 'superseded'],
  superseded: ['superseded', 'draft'],
};

/** What each page type is for, shown beside its name in the Type menu. */
const TYPE_HINT: Record<DocType, string> = {
  note: 'Working notes and quick text',
  brief: 'The objective, audience and scope of some work',
  decision: 'A decision, the options weighed and what follows',
  procedure: 'Steps to follow, with a way to check the result',
  reference: 'Facts to look up: an overview, the details and sources',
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

/** `overdue`: an approval past its review date, which no longer shows as approved. */
export function StatusBadge({ status, overdue }: { status: Status; overdue?: boolean }) {
  if (overdue && status === 'approved')
    return (
      <Badge tone="blocked" data-status="review_overdue">
        Review overdue
      </Badge>
    );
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

/**
 * On a phone each property is a 32px chip (Field) and its control fills the chip. The control's
 * ::before extends the touch area to 44px tall without making the chip taller.
 */
const triggerClass =
  "inline-flex h-7 min-w-0 items-center gap-1 rounded-md px-1.5 -mx-1.5 text-sm text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60 max-sm:relative max-sm:h-full max-sm:-mx-0 max-sm:px-0 max-sm:hover:bg-transparent max-sm:before:absolute max-sm:before:-inset-y-1.5 max-sm:before:-inset-x-1 max-sm:before:content-['']";

/** Who made a page: a person (round, with their photo if any) or an agent (a rounded square). */
export type DocOwner = { name: string; agent: boolean; avatarUrl?: string };

/**
 * Type, status, owner, tags and updated time, in one quiet row under the title. Type, status
 * and tags are edited in place; each change saves on its own.
 */
export function DocProperties({
  doc,
  canEdit,
  owner,
  onSettings,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  owner?: DocOwner;
  /** Opens the settings sheet at a field the page cannot set inline (a successor, a review date). */
  onSettings: (field: 'successor' | 'review') => void;
}) {
  const metadata = useMetadataEditor(doc._id, canEdit);
  const [busy, setBusy] = useState(false);
  const [now] = useState(Date.now);
  const status: Status = doc.status ?? 'draft';
  const docType: DocType = doc.docType ?? 'note';
  const base: MetadataBase = { version: doc.metadataVersion ?? 0, token: metadata.baseToken };
  const save = async (patch: Partial<Parameters<typeof metadata.save>[0]>, message: string, from: MetadataBase = base) => {
    setBusy(true);
    try {
      await metadata.save({ docId: doc._id, expectedMetadataVersion: from.version, ...patch }, from.token);
      toast.success(message);
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  // Approving again once the review date has passed renews the approval.
  const lapsed = shownStatus(doc, now) === 'review_overdue';
  const chooseStatus = (next: Status) => {
    if (next === status && !(lapsed && next === 'approved')) return;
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
      className="flex flex-wrap items-center gap-2 py-2.5 text-sm sm:gap-x-5 sm:gap-y-2 sm:border-y"
    >
      <Field label="Type">
        {canEdit ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={<button type="button" className={triggerClass} disabled={busy || !metadata.ready} />}
            >
              {templates[docType].label}
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-80">
              <DropdownMenuRadioGroup
                value={docType}
                onValueChange={(value) => {
                  if (value !== docType) void save({ docType: value as DocType }, 'Type changed');
                }}
              >
                {(Object.keys(templates) as DocType[]).map((key) => (
                  <DropdownMenuRadioItem key={key} value={key} className="items-start">
                    <span className="grid min-w-0 gap-0.5">
                      <span>{templates[key].label}</span>
                      <span className="text-xs font-normal text-muted-foreground">{TYPE_HINT[key]}</span>
                    </span>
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
            <DropdownMenuTrigger
              render={<button type="button" className={triggerClass} disabled={busy || !metadata.ready} />}
            >
              <StatusBadge status={status} overdue={lapsed} />
              <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-48">
              <DropdownMenuRadioGroup
                value={lapsed ? 'review_overdue' : status}
                onValueChange={(value) => chooseStatus(value as Status)}
              >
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
            <StatusBadge status={status} overdue={lapsed} />
          </span>
        )}
      </Field>
      {owner && (
        <Field label="Owner">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <Avatar name={owner.name} agent={owner.agent} url={owner.avatarUrl} size={18} />
            {owner.name}
          </span>
        </Field>
      )}
      <Field label="Tags">
        <TagsEditor
          doc={doc}
          canEdit={canEdit}
          base={base}
          onSave={(tags, from) => save({ tags }, 'Tags saved', from)}
          busy={busy || !metadata.ready}
        />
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
    <div className="flex min-w-0 max-w-full items-center gap-2 max-sm:h-8 max-sm:gap-1.5 max-sm:rounded-full max-sm:border max-sm:bg-muted/40 max-sm:px-2.5 sm:shrink-0">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
    </div>
  );
}

/** The tags a draft lists, in order and without repeats. */
function tagsIn(text: string) {
  return [
    ...new Set(
      text
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}

/**
 * Tags as chips. Removing one or typing a new one changes the draft; Enter or leaving saves it.
 * Suggestions are the tags already used on the workspace's pages, so a tag keeps one spelling.
 */
function TagsEditor({
  doc,
  canEdit,
  busy,
  onSave,
  base,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  busy: boolean;
  base: MetadataBase;
  onSave: (tags: string[], base: MetadataBase) => Promise<void>;
}) {
  const tags = doc.tags ?? [];
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [started, setStarted] = useState<{ tags: string; base: MetadataBase }>();
  // The workspace's tags come from its pages; read only while the editor is open.
  const pages = useQuery(
    api.knowledge.page,
    open && canEdit ? { workspaceId: doc.workspaceId, paginationOpts: { numItems: 100, cursor: null } } : 'skip',
  );
  const chosen = tagsIn(draft);
  const typed = (draft.split(',').pop() ?? '').trim().toLowerCase();
  const known = [
    ...new Set<string>((pages?.page ?? []).flatMap((page: { tags?: string[] }) => page.tags ?? [])),
  ].filter((tag) => !chosen.includes(tag) && tag.toLowerCase().includes(typed));
  const commit = async () => {
    const next = tagsIn(draft);
    setOpen(false);
    if (started && next.join('\u0000') !== started.tags) await onSave(next, started.base);
  };
  const list = (
    <span className="flex min-w-0 flex-wrap items-center gap-1">
      {tags.length ? (
        <>
          {tags.map((tag, index) => (
            <Badge
              key={tag}
              variant="outline"
              tone="neutral"
              className={`max-w-40 truncate ${index > 0 ? 'max-sm:hidden' : ''}`}
            >
              {tag}
            </Badge>
          ))}
          {/* A phone shows the first tag and a count; the chip stays one line tall. */}
          {tags.length > 1 && <span className="text-xs text-muted-foreground sm:hidden">+{tags.length - 1}</span>}
        </>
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
        if (next) {
          setDraft(tags.join(', '));
          setStarted({ tags: tags.join('\u0000'), base });
        } else void commit();
        setOpen(next);
      }}
    >
      <PopoverTrigger
        render={
          <button type="button" className={`${triggerClass} max-w-[16rem] min-w-0 max-sm:max-w-full`} disabled={busy} />
        }
      >
        {list}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 gap-3 p-3">
        <p className="text-sm font-medium">Tags</p>
        {chosen.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Chosen tags">
            {chosen.map((tag) => (
              <li key={tag}>
                <Badge variant="outline" tone="neutral" className="gap-1 pr-1">
                  {tag}
                  <button
                    type="button"
                    aria-label={`Remove ${tag}`}
                    className="grid size-4 place-items-center rounded-sm hover:bg-muted"
                    onClick={() => setDraft(chosen.filter((item) => item !== tag).join(', '))}
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </Badge>
              </li>
            ))}
          </ul>
        )}
        <Input
          autoFocus
          value={draft}
          placeholder="Add a tag"
          aria-describedby="doc-tags-hint"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !composing(event)) {
              event.preventDefault();
              void commit();
            }
          }}
          className="font-normal"
        />
        {known.length > 0 && (
          <div className="grid gap-1.5">
            <p className="text-xs text-muted-foreground">In this workspace</p>
            <ul className="flex flex-wrap gap-1.5" aria-label="Suggested tags">
              {known.slice(0, 10).map((tag) => (
                <li key={tag}>
                  <button
                    type="button"
                    className="rounded-full border px-2.5 py-0.5 text-xs text-ink-700 hover:bg-muted"
                    onClick={() => setDraft([...chosen, tag].join(', '))}
                  >
                    {tag}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p id="doc-tags-hint" className="text-xs text-muted-foreground">
          Separate tags with commas. Press Enter or leave the field to save.
        </p>
      </PopoverContent>
    </Popover>
  );
}
