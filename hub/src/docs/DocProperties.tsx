import { day, stamp } from '@/lib/dates';
import { Ago } from '@/lib/Ago';
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { ChevronRight, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Doc } from '../../shared/api';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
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
import type { TagEditor } from './useTagEditor';

type Status = NonNullable<Doc<'docs'>['status']>;
type DocType = keyof typeof templates;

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

/** A property's value as a ghost trigger: 28 px, text-1, the hover fill only. */
const triggerClass = 'h-7 max-sm:h-11 max-w-full min-w-0 justify-start gap-1 px-2 font-normal text-foreground';

/** Who made a page: a person (round, with their photo if any) or an agent (a rounded square). */
export type DocOwner = { name: string; agent: boolean; avatarUrl?: string };

/** "Claude", "Claude and Priya", "Claude, Codex and Priya". */
const listed = (names: string[]) => names.join(', ').replace(/, ([^,]*)$/, ' and $1');

/**
 * The line under a page's title: what the page is, who edited it last, and who is writing in it now. It opens the
 * page's properties: type, status, owner, tags and the review date. Each change saves on its own.
 */
export function DocProperties({
  doc,
  canEdit,
  owner,
  editor,
  writing = [],
  tagEditor,
  onSettings,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  owner?: DocOwner;
  /** Who edited it last, and the names of those whose words are arriving now. */
  editor?: string;
  writing?: string[];
  tagEditor: TagEditor;
  /** Opens the settings sheet at a field the page cannot set inline (a successor, a review date). */
  onSettings: (field: 'successor' | 'review') => void;
}) {
  const metadata = useMutation(api.knowledge.updateMetadata);
  const [busy, setBusy] = useState(false);
  const [now] = useState(Date.now);
  const [open, setOpen] = useState(() => !!tagEditor.original);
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
  const state = lapsed ? 'Review overdue' : status === 'draft' ? '' : STATUS_LABEL[status];
  const kind = docType === 'note' ? '' : templates[docType].label;
  const what = kind && state ? `${kind}, ${state.toLowerCase()}` : kind || state;
  return (
    <div data-slot="doc-properties">
      <Button
        variant="ghost"
        aria-expanded={open}
        aria-controls="doc-properties"
        onClick={() => setOpen((v) => !v)}
        className="doc-by"
      >
        <span>
          <span className="sr-only">Properties. </span>
          {what && `${what}. `}
          {writing.length ? (
            `${listed(writing)} ${writing.length > 1 ? 'are' : 'is'} writing with you.`
          ) : (
            <>Edited{editor && ` by ${editor}`} <Ago at={doc.updatedAt} />.</>
          )}
          <ChevronRight aria-hidden />
        </span>
      </Button>
      {/* Said once when it changes. The line above is a button's name, which nothing reads out by itself. */}
      <p role="status" className="sr-only">{writing.length ? `${listed(writing)} writing` : ''}</p>
      {open && (
        <div id="doc-properties" role="group" aria-label="Page properties" className="doc-properties">
          <Field label="Type">
            {canEdit ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button variant="ghost" size="sm" className={triggerClass} disabled={busy} />}
                >
                  {templates[docType].label}
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" width="lg">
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
                          <span className="text-xs font-normal text-subtle-foreground">{TYPE_HINT[key]}</span>
                        </span>
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <span className="px-2">{templates[docType].label}</span>
            )}
          </Field>
          <Field label="Status">
            {canEdit ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button variant="ghost" size="sm" className={triggerClass} disabled={busy} />}
                >
                  <StatusBadge status={status} overdue={lapsed} />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" width="sm">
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
              <span className="px-2">
                <StatusBadge status={status} overdue={lapsed} />
              </span>
            )}
          </Field>
          {owner && (
            <Field label="Owner">
              <span className="inline-flex min-w-0 items-center gap-2 px-2">
                <Avatar name={owner.name} agent={owner.agent} url={owner.avatarUrl} size="xs" />
                <span className="truncate">{owner.name}</span>
              </span>
            </Field>
          )}
          <Field label="Edited">
            <time dateTime={new Date(doc.updatedAt).toISOString()} className="truncate px-2">
              {stamp(doc.updatedAt)}{editor && `, ${editor}`}
            </time>
          </Field>
          <Field label="Tags">
            <TagsEditor
              editor={tagEditor}
              doc={doc}
              canEdit={canEdit}
              onSave={(tags, expectedMetadataVersion) => save({ tags, expectedMetadataVersion }, 'Tags saved')}
              busy={busy}
            />
          </Field>
          {reviewDue !== undefined && (
            <Field label="Review by">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => onSettings('review')}
                className={`${triggerClass} ${overdue ? 'text-danger-fg' : ''}`}
                aria-label={`Review by ${day(reviewDue)}. Open settings`}
              >
                {overdue ? 'Overdue, ' : ''}
                {day(reviewDue)}
              </Button>
            </Field>
          )}
        </div>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex h-8 min-w-0 items-center gap-2 text-sm max-sm:h-11">
      <span className="w-22 shrink-0 text-xs text-subtle-foreground">{label}</span>
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
    </div>
  );
}

/**
 * Tags as chips. Enter or leaving saves the draft.
 * Suggestions are the tags already used on the workspace's pages, so a tag keeps one spelling.
 */
function TagsEditor({
  editor,
  doc,
  canEdit,
  busy,
  onSave,
}: {
  doc: Doc<'docs'>;
  canEdit: boolean;
  busy: boolean;
  editor: TagEditor;
  onSave: (tags: string[], version: number) => Promise<void>;
}) {
  const tags = doc.tags ?? [];
  const { original, setOriginal, selected, setSelected, draft, setDraft } = editor;
  const open = original !== undefined;
  const select = (items: string[]) => {
    setSelected(items);
    setDraft('');
  };
  // The workspace's tags come from its pages; read only while the editor is open.
  const pages = useQuery(
    api.knowledge.page,
    open && canEdit ? { workspaceId: doc.workspaceId, paginationOpts: { numItems: 100, cursor: null } } : 'skip',
  );
  // Saved tags and suggestions can contain commas. Only split what the person typed.
  const added = draft.split(',').map((tag) => tag.trim()).filter(Boolean);
  const chosen = [...new Set([...selected, ...added])];
  const typed = (draft.split(',').pop() ?? '').trim().toLowerCase();
  const known = [
    ...new Set<string>((pages?.page ?? []).flatMap((page: { tags?: string[] }) => page.tags ?? [])),
  ].filter((tag) => !chosen.includes(tag) && tag.toLowerCase().includes(typed));
  const commit = async () => {
    setOriginal(undefined);
    if (!original) return;
    if (chosen.join('\u0000') !== original.tags.join('\u0000')) await onSave(chosen, original.version);
  };
  const list = (
    <span className="flex min-w-0 items-center gap-1 overflow-hidden">
      {tags.length ? (
        tags.map((tag) => (
          <Badge key={tag} variant="outline" tone="neutral" className="max-w-40 truncate">
            {tag}
          </Badge>
        ))
      ) : (
        <span className="text-subtle-foreground">{canEdit ? 'Add tags' : 'None'}</span>
      )}
    </span>
  );
  if (!canEdit) return <span className="flex min-w-0 px-2">{list}</span>;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setOriginal({ tags, version: doc.metadataVersion ?? 0 });
          select(tags);
        } else void commit();
      }}
    >
      <PopoverTrigger
        render={<Button variant="ghost" size="sm" className={triggerClass} disabled={busy} focusableWhenDisabled />}
      >
        {list}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 gap-3 p-3">
        <p className="type-label">Tags</p>
        {chosen.length > 0 && (
          <ul className="flex flex-wrap gap-1.5" aria-label="Chosen tags">
            {chosen.map((tag) => (
              <li key={tag}>
                <Badge variant="outline" tone="neutral" className="gap-1 pr-0.5">
                  {tag}
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`Remove ${tag}`}
                    className="size-4"
                    onClick={() => select(chosen.filter((item) => item !== tag))}
                  >
                    <X className="size-3" aria-hidden />
                  </Button>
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
        />
        {known.length > 0 && (
          <div className="grid gap-1.5">
            <p className="type-label">In this workspace</p>
            <ul className="flex flex-wrap gap-1.5" aria-label="Suggested tags">
              {known.slice(0, 10).map((tag) => (
                <li key={tag}>
                  <Button variant="secondary" size="xs" onClick={() => select([...chosen, tag])}>
                    {tag}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p id="doc-tags-hint" className="text-xs text-subtle-foreground">
          Separate tags with commas
        </p>
      </PopoverContent>
    </Popover>
  );
}
