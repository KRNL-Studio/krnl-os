import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { past } from '@/lib/dates';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { useServerReason } from '@/components/serverAction';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { List, ListRow } from '@/components/ui/list-row';
import { Skeleton } from '@/components/ui/skeleton';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { AutosaveInput, AutosaveTextarea, Saved, SettingsGroup, SettingsList, SettingsRow, useSaved } from '@/pages/SettingsSection';
import { isCloudGuest, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';

/** The same cap the hub enforces (convex/workingRules.ts). */
export const RULES_MAX = 4000;
/** How long after the last key the rules save themselves. */
export const RULES_IDLE_MS = 1000;

/**
 * One block of working rules (KOB-124): the workspace's, or one project's. Everyone who can see the project reads
 * them; owners and admins change them. One textarea that saves itself a second after typing stops and on blur, with
 * "Saved" under it (spec 7, Rules). Saving names the revision it started from, so two people never overwrite each
 * other unseen: when someone else saves first, autosave stops and says so.
 */
export function RulesEditor({ workspaceId, projectId, label }: { workspaceId: Id<'workspaces'>; projectId?: Id<'projects'>; label: string }) {
  const rules = useQuery(api.workingRules.get, { workspaceId, projectId });
  const save = useMutation(api.workingRules.save);
  // The revision the draft started from, the text that revision holds, and the draft itself.
  const [base, setBase] = useState<number | null>(null);
  const [savedText, setSavedText] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, flash] = useSaved();
  const length = draft.trim().length;
  const reason = useServerReason();
  const dirty = base !== null && draft.trim() !== savedText;
  const stale = !!rules && base !== null && dirty && rules.revision !== base;
  const over = length > RULES_MAX;

  useEffect(() => {
    if (rules && !dirty && !busy) {
      setBase(rules.revision);
      setSavedText(rules.text);
      setDraft(rules.text);
    }
    // Only a new revision from the server resets the draft, never the person's own typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rules?.revision, rules?.text]);

  const submit = async () => {
    if (reason || base === null || !dirty || stale || over || busy) return;
    const text = draft;
    setBusy(true);
    try {
      const revision = await save({ workspaceId, projectId, text, expectedRevision: base });
      setBase(revision);
      setSavedText(text.trim());
      flash();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const latest = useRef(submit);
  useEffect(() => {
    latest.current = submit;
  });
  useEffect(() => {
    if (reason || !dirty || stale || over || busy) return;
    const t = setTimeout(() => void latest.current(), RULES_IDLE_MS);
    return () => clearTimeout(t);
  }, [draft, dirty, stale, over, busy, reason]);

  if (rules === undefined)
    return (
      <div role="status" aria-label="Loading the rules" className="space-y-2">
        <Skeleton className="h-60 w-full rounded-md" />
      </div>
    );
  if (rules === null) return <p className="text-sm text-muted-foreground">You cannot see these rules.</p>;

  const changed = rules.updatedAt
    ? `Changed${rules.updatedBy ? ` by ${rules.updatedBy}` : ''} ${past(rules.updatedAt)}`
    : null;

  if (!rules.canEdit) {
    return (
      <div className="space-y-2">
        {rules.text ? <p className="text-base whitespace-pre-wrap">{rules.text}</p> : <p className="text-sm text-muted-foreground">No working rules yet</p>}
        <p className="text-xs text-subtle-foreground">{changed ? `${changed}. ` : ''}Only an owner or admin can change them.</p>
      </div>
    );
  }

  const id = `rules-${projectId ?? 'workspace'}`;
  return (
    <div className="space-y-2">
      <Label htmlFor={id} className="sr-only">
        {label}
      </Label>
      <Textarea
        id={id}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => void submit()}
        rows={12}
        aria-invalid={over || undefined}
        placeholder="How AIs should work here. For example, one review, one check of the fixes, then merge."
        className="min-h-60"
      />
      <div className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-subtle-foreground">
        {reason && dirty ? <span role="status">{reason}. Changes are waiting to save.</span> : changed && <span>{changed}</span>}
        <span className="ml-auto flex items-center gap-3">
          {length > RULES_MAX * 0.9 && (
            <span className={cn('tabular-nums', over && 'text-danger-fg')}>
              {length.toLocaleString('en-GB')} / {RULES_MAX.toLocaleString('en-GB')}
            </span>
          )}
          <Saved shown={saved && !dirty} />
        </span>
      </div>
      {stale && (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-danger-fg">
          <span>Someone else saved these rules while you typed. Copy your text, then load theirs.</span>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              setBase(rules.revision);
              setSavedText(rules.text);
              setDraft(rules.text);
            }}
          >
            Load theirs
          </Button>
        </div>
      )}
    </div>
  );
}

/** The same bounds the hub enforces (convex/reviews.ts). */
export const ROUNDS_MAX = 10;
export const BLOCKING_MAX = 10;

export const lines = (text: string) => [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];

/** Rounds as typed, or why they are refused. */
export function parseRounds(typed: string): number {
  const n = Number(typed);
  if (!Number.isInteger(n) || n < 1 || n > ROUNDS_MAX) throw new Error(`Pick 1 to ${ROUNDS_MAX} rounds`);
  return n;
}

/**
 * A project's limit on review rounds and which findings block (KOB-125), as two settings rows that save themselves.
 * They travel with its working rules and share their revision.
 */
function ReviewRules({ workspaceId, projectId }: { workspaceId: Id<'workspaces'>; projectId: Id<'projects'> }) {
  const rules = useQuery(api.workingRules.get, { workspaceId, projectId });
  const save = useMutation(api.workingRules.saveReview);
  const review = rules?.review;
  if (!rules || !review) return null;
  const send = (maxRounds: number, blocking: string[]) => save({ workspaceId, projectId, maxRounds, blocking, expectedRevision: rules.revision });
  if (!rules.canEdit)
    return (
      <SettingsGroup title="Reviews">
        <SettingsRow title="Rounds per issue" description="A round past this is refused">
          <span className="text-sm tabular-nums">{review.maxRounds}</span>
        </SettingsRow>
        <SettingsRow title="Findings that block" description={review.blocking.join('; ') || 'None'} />
      </SettingsGroup>
    );
  return (
    <SettingsGroup title="Reviews">
      <SettingsRow title="Rounds per issue" description="A round past this is refused. A person can allow one more" htmlFor="review-rounds">
        <AutosaveInput
          id="review-rounds"
          value={String(review.maxRounds)}
          className="w-20"
          inputClassName="tabular-nums"
          onSave={(typed) => send(parseRounds(typed), review.blocking)}
        />
      </SettingsRow>
      <SettingsRow
        title="Findings that block"
        description={`One per line, at most ${BLOCKING_MAX}. Others stay open and do not hold up Done`}
        below={
          <AutosaveTextarea
            id="review-blocking"
            aria-label="Findings that block, one per line"
            value={review.blocking.join('\n')}
            rows={4}
            onSave={(text) => {
              const kinds = lines(text);
              if (kinds.length > BLOCKING_MAX) throw new Error(`At most ${BLOCKING_MAX} lines`);
              return send(review.maxRounds, kinds);
            }}
          />
        }
      />
    </SettingsGroup>
  );
}

/** Settings > Rules: the workspace's own, then the way to each project's. */
export function WorkspaceRules() {
  const w = useWorkspace();
  const projects = w.projects.filter((p) => p.perms.issues !== 'none' && p.project.status !== 'archived');
  const base = `/w/${w.workspace._id}`;
  return (
    <>
      <SettingsList title="Workspace rules">
        <RulesEditor workspaceId={w.workspace._id} label="Workspace rules" />
      </SettingsList>
      <SettingsList title="Project rules" empty={!projects.length}>
        <List aria-label="Project rules" density="default" columns={['16px']} trailingColumns={['56px']}>
          {projects.map(({ project }) => (
            <ListRow
              key={project._id}
              title={project.name}
              lead={[<CrumbMark key="m" colour={project.color} />]}
              trailing={[
                <span key="k" className="font-mono">
                  {project.key}
                </span>,
              ]}
              href={`${base}/p/${project._id}/settings/rules`}
            />
          ))}
        </List>
      </SettingsList>
    </>
  );
}

/** Project settings > Rules: the project's working rules on top of the workspace's, and its review rounds. */
export function ProjectRulesTab({ projectId, name }: { projectId: Id<'projects'>; name: string }) {
  const w = useWorkspace();
  // Going from one project's rules to another's keeps this tab mounted (the project routes are not keyed), so the
  // editors are keyed by project: a draft, its revision and its pending autosave never carry to the next project.
  return (
    <>
      <RulesEditor key={projectId} workspaceId={w.workspace._id} projectId={projectId} label={`Working rules for ${name}`} />
      <p className="mt-1 text-xs text-subtle-foreground">
        {isCloudGuest(w) ? 'Only workspace members can read the workspace rules.' : (
          <>
            Added to the{' '}
            <Link to={`/w/${w.workspace._id}/settings/rules`} className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
              workspace rules
            </Link>
            .
          </>
        )}
      </p>
      <div className="mt-8">
        <ReviewRules key={projectId} workspaceId={w.workspace._id} projectId={projectId} />
      </div>
    </>
  );
}
