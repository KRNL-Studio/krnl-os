import { stamp } from '@/lib/dates';
import { useRef, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { ListSkeleton } from '@/components/ui/skeleton';
import { OptionSelect } from '@/components/OptionSelect';
import { PageBody, PageSection } from '@/shell/PageBody';
import { useWorkspace } from '@/shell/workspace';
import { useSkeletonDelay } from '@/shell/QueryState';
import { aiNames } from '@/lib/aiName';
import { errorText } from '@/lib/errors';
import { isFormIdentity } from '@/lib/members';
import { cn } from '@/lib/utils';

type IssueRow = NonNullable<FunctionReturnType<typeof api.issues.list>>['rows'][number];
type QueueRow = FunctionReturnType<typeof api.workQueue.list>['rows'][number];
type Job = NonNullable<QueueRow['issue']['workQueue']>;
const LABEL = {
  queued: 'Ready',
  working: 'Working',
  in_review: 'Needs review',
  accepted: 'Accepted',
  canceled: 'Canceled',
};

/** The word for a job's state: what a person reads in its row. */
export function jobState(job: Pick<Job, 'state' | 'attempts' | 'maxAttempts'>, blocked: boolean): string {
  if (job.state === 'queued' && blocked) return 'Blocked';
  if (job.state === 'queued' && job.attempts >= job.maxAttempts) return 'Attempt limit reached';
  return LABEL[job.state];
}

const FIELD = 'flex flex-col gap-1.5';
const FIELD_LABEL = 'text-xs text-subtle-foreground';

export function WorkQueue({
  projectId,
  issues,
  canEdit,
  base,
}: {
  projectId: Id<'projects'>;
  issues: IssueRow[];
  canEdit: boolean;
  base: string;
}) {
  const w = useWorkspace();
  const data = useQuery(api.workQueue.list, { projectId });
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const configure = useMutation(api.workQueue.configure);
  const late = useSkeletonDelay(data === undefined);
  const [issueId, setIssueId] = useState('');
  const [workerId, setWorkerId] = useState('');
  const [reviewerId, setReviewerId] = useState<string>(w.me._id);
  const [budget, setBudget] = useState('60');
  const [attempts, setAttempts] = useState('3');
  const [dependencies, setDependencies] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const available = issues.filter((r) => !r.issue.workQueue && ['todo', 'backlog'].includes(r.issue.status));
  const selected = available.find((r) => r.issue._id === issueId) ?? available[0];
  const all = (members ?? []).filter((m) => !isFormIdentity(m.member));
  const named = aiNames(all.map((m) => m.member.name));
  const people = all.map((m) => ({ value: m.member._id, label: named(m.member.name) }));
  const reviewers = (members ?? [])
    .filter((m) => m.member.kind === 'human')
    .map((m) => ({ value: m.member._id, label: m.member.name }));
  const eligibleDependencies = (data?.rows ?? []).filter(
    (r) => r.issue.folderId === selected?.issue.folderId && r.issue.workQueue?.state !== 'canceled',
  );
  const canAdd = canEdit && w.me.kind === 'human' && available.length > 0;

  return (
    <PageBody width="list">
      <PageSection title="Work queue" count={data?.rows.length}>
        {data === undefined ? (
          late && <ListSkeleton density="two-line" rows={4} />
        ) : !data.rows.length ? (
          <p className="py-2 text-sm text-subtle-foreground">Nothing queued yet</p>
        ) : (
          <>
            <ol className="flex flex-col border-t border-border">
              {data.rows.map((row) => (
                <JobRow
                  key={row.issue._id}
                  row={row}
                  canEdit={canEdit}
                  base={base}
                  dependencies={data.rows.filter((d) => row.issue.workQueue!.dependsOn.includes(d.issue._id))}
                />
              ))}
            </ol>
            {data.truncated && (
              <p role="status" className="mt-2 text-xs text-subtle-foreground">
                The latest 100 jobs, open work first
              </p>
            )}
          </>
        )}
      </PageSection>

      {canAdd && (
        <PageSection title="Add to queue">
          <form
            aria-label="Add issue to work queue"
            className="flex flex-col gap-3"
            onSubmit={async (e) => {
              e.preventDefault();
              if (sending.current || !selected) return;
              sending.current = true;
              setBusy(true);
              setError('');
              try {
                await configure({
                  issueId: selected.issue._id,
                  workerId: workerId ? (workerId as Id<'members'>) : undefined,
                  reviewerId: reviewerId as Id<'members'>,
                  budgetMinutes: Number(budget),
                  maxAttempts: Number(attempts),
                  dependsOn: dependencies as Id<'issues'>[],
                });
                setIssueId('');
                setDependencies([]);
              } catch (err) {
                setError(errorText(err));
              } finally {
                sending.current = false;
                setBusy(false);
              }
            }}
          >
            <div className={FIELD}>
              <label htmlFor="queue-issue" className={FIELD_LABEL}>
                Issue
              </label>
              <OptionSelect
                id="queue-issue"
                className="w-full"
                aria-label="Queue issue"
                value={selected?.issue._id ?? ''}
                onChange={(v) => {
                  setIssueId(v);
                  setDependencies([]);
                }}
                options={available.map((r) => ({ value: r.issue._id, label: `${r.key}: ${r.issue.title}` }))}
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className={FIELD}>
                <label htmlFor="queue-worker" className={FIELD_LABEL}>
                  Worker
                </label>
                <OptionSelect
                  id="queue-worker"
                  className="w-full"
                  aria-label="Queue worker"
                  value={workerId}
                  onChange={setWorkerId}
                  options={[{ value: '', label: 'Keep assignee, or leave open' }, ...people]}
                />
              </div>
              <div className={FIELD}>
                <label htmlFor="queue-reviewer" className={FIELD_LABEL}>
                  Human reviewer
                </label>
                <OptionSelect
                  id="queue-reviewer"
                  className="w-full"
                  aria-label="Queue reviewer"
                  value={reviewerId}
                  onChange={setReviewerId}
                  options={reviewers}
                />
              </div>
              <label className={FIELD}>
                <span className={FIELD_LABEL}>Minutes per attempt</span>
                <Input
                  aria-label="Minutes per attempt"
                  type="number"
                  min={5}
                  max={240}
                  required
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                />
              </label>
              <label className={FIELD}>
                <span className={FIELD_LABEL}>Attempt limit</span>
                <Input
                  aria-label="Attempt limit"
                  type="number"
                  min={1}
                  max={5}
                  required
                  value={attempts}
                  onChange={(e) => setAttempts(e.target.value)}
                />
              </label>
            </div>
            {eligibleDependencies.length > 0 && (
              <fieldset className="flex flex-col">
                <legend className={cn(FIELD_LABEL, 'mb-1')}>Wait for accepted results</legend>
                {eligibleDependencies.map((r) => (
                  <label className="flex min-h-8 items-center gap-2 text-sm" key={r.issue._id}>
                    <Checkbox
                      checked={dependencies.includes(r.issue._id)}
                      onCheckedChange={(on) =>
                        setDependencies((d) => (on ? [...d, r.issue._id] : d.filter((id) => id !== r.issue._id)))
                      }
                    />
                    <span>
                      {r.key}: {r.issue.title}
                    </span>
                  </label>
                ))}
              </fieldset>
            )}
            {error && (
              <p role="alert" className="text-xs text-danger-fg">
                {error}
              </p>
            )}
            <div>
              <Button type="submit" variant="secondary" size="sm" disabled={busy}>
                Add to queue
              </Button>
            </div>
          </form>
        </PageSection>
      )}
    </PageBody>
  );
}

function JobRow({
  row,
  canEdit,
  base,
  dependencies,
}: {
  row: QueueRow;
  canEdit: boolean;
  base: string;
  dependencies: QueueRow[];
}) {
  const w = useWorkspace();
  const claim = useMutation(api.workQueue.claim);
  const submit = useMutation(api.workQueue.submit);
  const review = useMutation(api.workQueue.review);
  const recover = useMutation(api.workQueue.recover);
  const job = row.issue.workQueue!;
  const [summary, setSummary] = useState('');
  const [pullRequest, setPullRequest] = useState('');
  const [evidenceUrl, setEvidenceUrl] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const act = async (fn: () => Promise<unknown>, done?: () => void) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
      done?.();
    } catch (err) {
      setError(errorText(err));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  // A note belongs to the review or recovery it was written for: once that lands, the box is empty again, so it
  // cannot cancel the job or start the next review by itself.
  const clearNote = () => setNote('');
  const args = { issueId: row.issue._id, revision: job.revision };
  const human = w.me.kind === 'human';
  const mine = job.claimedBy === w.me._id;
  const closed = job.state === 'accepted' || job.state === 'canceled';
  const exhausted = job.attempts >= job.maxAttempts;
  return (
    <li>
      <section
        aria-label={`${row.key}: ${row.issue.title}`}
        className="flex flex-col gap-2 border-b border-border py-3"
      >
        <div className="flex min-h-6 flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="font-mono text-xs text-subtle-foreground">{row.key}</span>
          <Link
            className="min-w-0 flex-1 text-sm font-medium break-words hover:underline"
            to={`${base}/${row.issue._id}`}
          >
            {row.issue.title}
          </Link>
          <span className="text-xs text-muted-foreground">{jobState(job, row.blocked)}</span>
        </div>
        <p className="text-xs break-words text-subtle-foreground">
          {row.owner} works, {row.reviewer} reviews · attempt {job.attempts} of {job.maxAttempts} · {job.budgetMinutes}{' '}
          min each
          {job.state === 'working' && job.expiresAt && (
            <> · ends {stamp(job.expiresAt)}</>
          )}
        </p>
        {job.dependsOn.length > 0 && (
          <ul aria-label={`Dependencies ${row.key}`} className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            {dependencies.map((d) => (
              <li key={d.issue._id} className="break-words">
                Waits for{' '}
                <Link className="hover:underline" to={`${base}/${d.issue._id}`}>
                  {d.key}: {d.issue.title}
                </Link>{' '}
                · {LABEL[d.issue.workQueue!.state]}
              </li>
            ))}
            {dependencies.length < job.dependsOn.length && (
              <li>Some dependencies are unavailable, so this stays blocked</li>
            )}
          </ul>
        )}
        {job.summary && (
          <div className="flex flex-col gap-1">
            <p className="text-sm break-words whitespace-pre-wrap">{job.summary}</p>
            <div className="flex flex-wrap gap-4 text-xs">
              <a
                className="text-muted-foreground hover:text-foreground hover:underline"
                href={job.pullRequest}
                target="_blank"
                rel="noreferrer"
              >
                Pull request
              </a>
              <a
                className="text-muted-foreground hover:text-foreground hover:underline"
                href={job.evidenceUrl}
                target="_blank"
                rel="noreferrer"
              >
                Evidence
              </a>
              {job.runId && (
                <Link
                  className="text-muted-foreground hover:text-foreground hover:underline"
                  to={`/w/${w.workspace._id}/agents?run=${job.runId}`}
                >
                  Run
                </Link>
              )}
            </div>
          </div>
        )}
        {job.reviewNote && (
          <p className="text-sm break-words whitespace-pre-wrap text-muted-foreground">Note: {job.reviewNote}</p>
        )}
        {canEdit &&
          job.state === 'queued' &&
          !row.blocked &&
          !exhausted &&
          job.reviewerId !== w.me._id &&
          (!row.issue.assigneeId || row.issue.assigneeId === w.me._id) && (
            <div>
              <Button requiresServer size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => claim(args))}>
                Claim attempt
              </Button>
            </div>
          )}
        {canEdit && job.state === 'working' && mine && (
          <form
            className="flex flex-col gap-2"
            aria-label={`Submit result ${row.key}`}
            onSubmit={(e) => {
              e.preventDefault();
              void act(() => submit({ ...args, summary, pullRequest, evidenceUrl }));
            }}
          >
            <Textarea
              aria-label={`Result summary ${row.key}`}
              placeholder="What changed, checks and limitations"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              required
              maxLength={4000}
            />
            <Input
              aria-label={`Pull request ${row.key}`}
              placeholder="https://github.com/owner/repo/pull/123"
              type="url"
              required
              value={pullRequest}
              onChange={(e) => setPullRequest(e.target.value)}
            />
            <Input
              aria-label={`Evidence link ${row.key}`}
              placeholder="HTTPS link to verification evidence"
              type="url"
              required
              value={evidenceUrl}
              onChange={(e) => setEvidenceUrl(e.target.value)}
            />
            <div>
              <Button type="submit" size="sm" variant="secondary" disabled={busy}>
                Submit for review
              </Button>
            </div>
          </form>
        )}
        {canEdit && human && !closed && (
          <div className="flex flex-col gap-2">
            <Textarea
              aria-label={`Review note ${row.key}`}
              placeholder="Review findings or recovery reason"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={2000}
              rows={2}
            />
            <div className="flex flex-wrap gap-1">
              {job.state === 'in_review' && job.reviewerId === w.me._id && !mine && (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    requiresServer disabled={busy || !note.trim()}
                    onClick={() => void act(() => review({ ...args, accept: true, note }), clearNote)}
                  >
                    Accept result
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    requiresServer disabled={busy || !note.trim()}
                    onClick={() => void act(() => review({ ...args, accept: false, note }), clearNote)}
                  >
                    Request changes
                  </Button>
                </>
              )}
              {job.state === 'working' && (
                <Button
                  size="sm"
                  variant="ghost"
                  requiresServer disabled={busy || !note.trim()}
                  onClick={() => void act(() => recover({ ...args, cancel: false, note }), clearNote)}
                >
                  Recover expired attempt
                </Button>
              )}
              <Button
                size="sm"
                variant="danger"
                requiresServer disabled={busy || !note.trim()}
                onClick={() => void act(() => recover({ ...args, cancel: true, note }), clearNote)}
              >
                Cancel job
              </Button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs text-danger-fg">
            {error}
          </p>
        )}
      </section>
    </li>
  );
}
