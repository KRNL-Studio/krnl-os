import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link, useParams } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { ArrowRight } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { PageHeader } from '@/shell/PageHeader';
import { SettingsSection } from '@/pages/SettingsSection';
import { homeCrumb } from '@/shell/crumbs';
import { useProject, useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';

/** The same cap the hub enforces (convex/workingRules.ts), so the count turns red before Save is refused. */
const RULES_MAX = 4000;

/**
 * One page of working rules (KOB-124): the workspace's, or one project's. Everyone who can see the project reads
 * them; owners and admins change them. Saving names the revision it started from, so two people never overwrite
 * each other unseen.
 */
export function RulesEditor({
  workspaceId,
  projectId,
  label,
}: {
  workspaceId: Id<'workspaces'>;
  projectId?: Id<'projects'>;
  label: string;
}) {
  const rules = useQuery(api.workingRules.get, { workspaceId, projectId });
  const save = useMutation(api.workingRules.save);
  // The revision the draft started from, and the draft itself. Both follow the saved rules until someone types.
  const [base, setBase] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = rules ? draft.trim() !== rules.text && base !== null : false;
  useEffect(() => {
    if (rules && !dirty) {
      setBase(rules.revision);
      setDraft(rules.text);
    }
    // Only a new revision from the server resets the draft, never the person's own typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rules?.revision, rules?.text]);

  if (rules === undefined) return <p className="text-base text-muted-foreground">Loading…</p>;
  if (rules === null) return <p className="text-base text-muted-foreground">You can't see these rules.</p>;

  const changed = rules.updatedAt
    ? `Revision ${rules.revision}, changed${rules.updatedBy ? ` by ${rules.updatedBy}` : ''} ${formatDistanceToNowStrict(rules.updatedAt, { addSuffix: true })}.`
    : null;

  if (!rules.canEdit) {
    return (
      <div className="space-y-2">
        {rules.text ? (
          <Card render={<p />} variant="padded" className="text-base whitespace-pre-wrap">
            {rules.text}
          </Card>
        ) : (
          <p className="text-base text-muted-foreground">No working rules yet.</p>
        )}
        <p className="text-xs text-muted-foreground">{changed} Only an owner or admin can change them.</p>
      </div>
    );
  }

  const stale = base !== null && base !== rules.revision;
  const length = draft.trim().length;
  const submit = async () => {
    if (base === null) return;
    setBusy(true);
    try {
      const revision = await save({ workspaceId, projectId, text: draft, expectedRevision: base });
      setBase(revision);
      toast.success(revision === base ? 'Nothing changed' : `Saved revision ${revision}`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Label htmlFor={`rules-${projectId ?? 'workspace'}`} className="sr-only">
        {label}
      </Label>
      <Textarea
        id={`rules-${projectId ?? 'workspace'}`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={10}
        placeholder="For example: one review, one check of the fixes, then merge. Stacked pull requests are fine."
        className="min-h-48 font-mono text-sm"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className={cn('text-xs text-muted-foreground tabular-nums', length > RULES_MAX && 'text-destructive')}>
          {length.toLocaleString('en-GB')} / {RULES_MAX.toLocaleString('en-GB')} characters
        </p>
        {changed && <p className="text-xs text-muted-foreground">{changed}</p>}
        <div className="ml-auto flex gap-2">
          {dirty && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setBase(rules.revision);
                setDraft(rules.text);
              }}
            >
              Discard
            </Button>
          )}
          <Button type="submit" size="sm" disabled={!dirty || busy || length > RULES_MAX}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
      {stale && (
        <p role="alert" className="text-sm text-destructive">
          Someone saved revision {rules.revision} while you were editing. Copy your text, discard, and add it again.
        </p>
      )}
    </form>
  );
}

/** The same bounds the hub enforces (convex/reviews.ts). */
const ROUNDS_MAX = 10;
const BLOCKING_MAX = 10;

const lines = (text: string) => [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];

/**
 * A project's limit on review rounds and which findings block (KOB-125). They travel with its working rules, so an
 * agent knows when to stop reviewing, and they share the rules' revision.
 */
function ReviewRulesEditor({ workspaceId, projectId }: { workspaceId: Id<'workspaces'>; projectId: Id<'projects'> }) {
  const rules = useQuery(api.workingRules.get, { workspaceId, projectId });
  const save = useMutation(api.workingRules.saveReview);
  const review = rules?.review;
  const savedRounds = review ? String(review.maxRounds) : '';
  const savedBlocking = review ? review.blocking.join('\n') : '';
  const [base, setBase] = useState<number | null>(null);
  const [rounds, setRounds] = useState('');
  const [blocking, setBlocking] = useState('');
  const [busy, setBusy] = useState(false);
  const dirty = base !== null && (rounds !== savedRounds || lines(blocking).join('\n') !== savedBlocking);
  useEffect(() => {
    if (review && !dirty) {
      setBase(rules.revision);
      setRounds(savedRounds);
      setBlocking(savedBlocking);
    }
    // Only a new revision from the server resets the form, never the person's own typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rules?.revision, savedRounds, savedBlocking]);

  if (!rules || !review) return null;
  const n = Number(rounds);
  const roundsOk = Number.isInteger(n) && n >= 1 && n <= ROUNDS_MAX;
  const kinds = lines(blocking);
  if (!rules.canEdit) {
    return (
      <Card render={<p />} variant="padded" className="text-base">
        Up to {review.maxRounds} review {review.maxRounds === 1 ? 'round' : 'rounds'} per issue. Only these findings block: {review.blocking.join('; ') || 'none'}.
      </Card>
    );
  }
  const submit = async () => {
    if (base === null || !roundsOk) return;
    setBusy(true);
    try {
      const revision = await save({ workspaceId, projectId, maxRounds: n, blocking: kinds, expectedRevision: base });
      setBase(revision);
      toast.success(`Saved revision ${revision}`);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  // Its fields are one box, so the form is a Card.
  return (
    <Card
      render={<form />}
      variant="padded"
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="space-y-1">
        <Label htmlFor="review-rounds">Review rounds allowed per issue</Label>
        <Input
          id="review-rounds"
          type="number"
          inputMode="numeric"
          min={1}
          max={ROUNDS_MAX}
          value={rounds}
          onChange={(e) => setRounds(e.target.value)}
          aria-invalid={!roundsOk}
          className="w-24"
        />
        <p className="text-xs text-muted-foreground">
          A round past this is refused. A person can allow one more on the issue's page.
        </p>
      </div>
      <div className="space-y-1">
        <Label htmlFor="review-blocking">Findings that block, one per line</Label>
        <Textarea id="review-blocking" value={blocking} onChange={(e) => setBlocking(e.target.value)} rows={4} className="text-sm" />
        <p className={cn('text-xs text-muted-foreground', kinds.length > BLOCKING_MAX && 'text-destructive')}>
          Any other finding stays open on the issue and does not hold up Done. At most {BLOCKING_MAX} lines.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {!review.custom && <p className="text-xs text-muted-foreground">These are the defaults.</p>}
        <div className="ml-auto flex gap-2">
          {dirty && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setBase(rules.revision);
                setRounds(savedRounds);
                setBlocking(savedBlocking);
              }}
            >
              Discard
            </Button>
          )}
          {/* The rules' Save is the page's one main button, so this one is outline. */}
          <Button type="submit" variant="outline" size="sm" disabled={!dirty || busy || !roundsOk || kinds.length > BLOCKING_MAX}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </div>
    </Card>
  );
}

const ABOUT =
  'Agents receive these when they check in, and again with each issue they claim. Each live agent session is told once when they change.';

/** Settings → Working rules: the workspace's own, and the way to each project's. */
export function WorkspaceRules() {
  const w = useWorkspace();
  const projects = w.projects.filter((p) => p.perms.issues !== 'none');
  const base = `/w/${w.workspace._id}`;
  return (
    <>
      <SettingsSection title="Workspace rules" desc={`How agents should work anywhere in ${w.workspace.name}. ${ABOUT}`}>
        <RulesEditor workspaceId={w.workspace._id} label="Workspace rules" />
      </SettingsSection>
      {projects.length > 0 && (
        <SettingsSection title="Project rules" desc="Each project adds its own, for the agents working on its issues.">
          <Card render={<ul />} variant="list">
            {projects.map(({ project }) => (
              <li key={project._id}>
                <Link
                  to={`${base}/p/${project._id}/rules`}
                  aria-label={`Working rules for ${project.name}`}
                  className="flex items-center gap-2 px-3 py-2.5 text-base hover:bg-muted"
                >
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  <span className="font-mono text-xs text-muted-foreground">{project.key}</span>
                  <ArrowRight className="size-3.5 text-muted-foreground" aria-hidden />
                </Link>
              </li>
            ))}
          </Card>
        </SettingsSection>
      )}
    </>
  );
}

/** A project's working rules page, `p/:projectId/rules`. */
export function ProjectRules() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const entry = useProject(projectId)!;
  return (
    <>
      <PageHeader trail={[homeCrumb(w, projectId), { label: 'Working rules' }]} />
      {/* The same sections as Settings → Working rules, so the two pages that edit rules look alike. */}
      <div className="animate-rise mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-8">
        <SettingsSection
          title="Working rules"
          desc={
            <>
              How agents should work on {entry.project.name}, on top of the{' '}
              <Link to={`/w/${w.workspace._id}/settings/rules`} className="font-medium text-primary hover:underline">
                workspace rules
              </Link>
              . {ABOUT}
            </>
          }
        >
          <RulesEditor
            workspaceId={w.workspace._id}
            projectId={entry.project._id}
            label={`Working rules for ${entry.project.name}`}
          />
        </SettingsSection>
        <SettingsSection
          title="Review rounds"
          desc="How many rounds of review an issue gets, and which findings stop it being done. Agents receive these with the rules."
        >
          <ReviewRulesEditor workspaceId={w.workspace._id} projectId={entry.project._id} />
        </SettingsSection>
      </div>
    </>
  );
}
