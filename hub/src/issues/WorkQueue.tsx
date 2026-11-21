import { useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { OptionSelect } from '@/components/OptionSelect';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import { isFormIdentity } from '@/lib/members';

type IssueRow = NonNullable<FunctionReturnType<typeof api.issues.list>>['rows'][number];
type QueueRow = FunctionReturnType<typeof api.workQueue.list>['rows'][number];
const LABEL = {
  queued: 'Ready',
  working: 'Working',
  in_review: 'Needs review',
  accepted: 'Accepted',
  canceled: 'Canceled',
};

export function WorkQueue({
  projectId,
  issues,
  canEdit,
  base,
  top,
}: {
  projectId: Id<'projects'>;
  issues: IssueRow[];
  canEdit: boolean;
  base: string;
  /** Shown first in the queue's own scroll, so it scrolls away with the rest. */
  top?: ReactNode;
}) {
  const w = useWorkspace();
  const data = useQuery(api.workQueue.list, { projectId });
  const members = useQuery(api.members.list, { workspaceId: w.workspace._id });
  const configure = useMutation(api.workQueue.configure);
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
  const people = (members ?? [])
    .filter((m) => !isFormIdentity(m.member))
    .map((m) => ({ value: m.member._id, label: m.member.name }));
  const reviewers = (members ?? [])
    .filter((m) => m.member.kind === 'human')
    .map((m) => ({ value: m.member._id, label: m.member.name }));
  const eligibleDependencies = (data?.rows ?? []).filter(
    (r) => r.issue.folderId === selected?.issue.folderId && r.issue.workQueue?.state !== 'canceled',
  );

  return (
    <div className="min-h-0 flex-1 overflow-auto text-base">
      {top}
      {/* Content-box keeps the padding outside the 4xl measure, where it was when the scroll box held it. */}
      <div className="mx-auto box-content max-w-4xl space-y-5 p-4 md:p-6">
        <div>
          <h2 className="text-md font-semibold">Work queue</h2>
          <p className="text-base text-muted-foreground">
            Scope an existing issue, choose a worker and an independent human reviewer. Scope stays fixed after enrolment.
            Dependencies unlock after acceptance.
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Each attempt has a time budget and an attempt limit. Agents claim through KRNL OS tools. Time limits stop
            result submission; they do not stop a process on a device.
          </p>
        </div>
        {canEdit && w.me.kind === 'human' && available.length > 0 && (
          <Card
            render={<form />}
            variant="padded"
            className="space-y-3"
            aria-label="Add issue to work queue"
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
            <h3 className="font-semibold">Add an issue</h3>
            <div className="grid gap-1.5">
              <Label htmlFor="queue-issue">Issue</Label>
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
              <div className="grid gap-1.5">
                <Label htmlFor="queue-worker">Worker</Label>
                <OptionSelect
                  id="queue-worker"
                  className="w-full"
                  aria-label="Queue worker"
                  value={workerId}
                  onChange={setWorkerId}
                  options={[{ value: '', label: 'Keep assignee, or leave open' }, ...people]}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="queue-reviewer">Human reviewer</Label>
                <OptionSelect
                  id="queue-reviewer"
                  className="w-full"
                  aria-label="Queue reviewer"
                  value={reviewerId}
                  onChange={setReviewerId}
                  options={reviewers}
                />
              </div>
              <label className="grid gap-1.5">
                <span className="font-medium">Minutes per attempt</span>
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
              <label className="grid gap-1.5">
                <span className="font-medium">Attempt limit</span>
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
              <fieldset className="space-y-1">
                <legend className="mb-1 font-medium">Wait for accepted results</legend>
                {eligibleDependencies.map((r) => (
                  <label className="flex min-h-8 items-start gap-2 text-sm" key={r.issue._id}>
                    <Checkbox
                      className="mt-0.5 max-md:size-6"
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
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button type="submit" disabled={busy}>
              {busy ? 'Adding…' : 'Add to queue'}
            </Button>
          </Card>
        )}
        {data === undefined ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : (
          <>
            {data.truncated && (
              <p role="status">
                Showing 100 jobs: open work first, then the latest closed.
              </p>
            )}
            {!data.rows.length && (
              <Card render={<p />} variant="padded" className="text-muted-foreground">
                No queued work yet. Create an issue, then add its scope and reviewer here.
              </Card>
            )}
            {data.rows.map((row) => (
              <JobCard
                key={row.issue._id}
                row={row}
                canEdit={canEdit}
                base={base}
                dependencies={data.rows.filter((dependency) =>
                  row.issue.workQueue!.dependsOn.includes(dependency.issue._id),
                )}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}

function JobCard({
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
  const act = async (fn: () => Promise<unknown>) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const args = { issueId: row.issue._id, revision: job.revision };
  const human = w.me.kind === 'human';
  const mine = job.claimedBy === w.me._id;
  const closed = job.state === 'accepted' || job.state === 'canceled';
  const exhausted = job.attempts >= job.maxAttempts;
  return (
    <Card render={<section />} variant="padded" aria-label={`${row.key}: ${row.issue.title}`} className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Link
          className="min-w-0 break-words font-medium underline-offset-4 hover:underline"
          to={`${base}/${row.issue._id}`}
        >
          {row.key}: {row.issue.title}
        </Link>
        <Badge variant="soft">
          {job.state === 'queued' && row.blocked
            ? 'Blocked'
            : job.state === 'queued' && exhausted
              ? 'Attempt limit reached'
              : LABEL[job.state]}
        </Badge>
      </div>
      <p className="break-words text-sm text-muted-foreground">
        Worker: {row.owner} · Reviewer: {row.reviewer}
      </p>
      <p className="text-sm text-muted-foreground">
        Attempt {job.attempts} of {job.maxAttempts} · {job.budgetMinutes} minutes per attempt · {job.dependsOn.length}{' '}
        dependencies
      </p>
      {job.dependsOn.length > 0 && (
        <ul aria-label={`Dependencies ${row.key}`} className="space-y-1 text-sm">
          {dependencies.map((dependency) => (
            <li key={dependency.issue._id} className="break-words">
              <Link className="underline" to={`${base}/${dependency.issue._id}`}>
                {dependency.key}: {dependency.issue.title}
              </Link>{' '}
              · {LABEL[dependency.issue.workQueue!.state]}
            </li>
          ))}
          {dependencies.length < job.dependsOn.length && (
            <li>Some dependencies are unavailable. This job stays blocked.</li>
          )}
        </ul>
      )}
      {job.state === 'working' && job.expiresAt && (
        <p className="text-sm">
          Budget ends {new Date(job.expiresAt).toLocaleString()}. An expired attempt needs human recovery.
        </p>
      )}
      {job.summary && (
        <div className="space-y-2">
          <p className="whitespace-pre-wrap break-words">{job.summary}</p>
          <div className="flex flex-wrap gap-4 text-sm">
            <a className="underline" href={job.pullRequest} target="_blank" rel="noreferrer">
              Review pull request
            </a>
            <a className="underline" href={job.evidenceUrl} target="_blank" rel="noreferrer">
              Inspect evidence
            </a>
            {job.runId && (
              <Link className="underline" to={`/w/${w.workspace._id}/agents?run=${job.runId}`}>
                Run recorded
              </Link>
            )}
          </div>
        </div>
      )}
      {job.reviewNote && (
        <p className="whitespace-pre-wrap break-words text-sm">Review or recovery: {job.reviewNote}</p>
      )}
      {canEdit &&
        job.state === 'queued' &&
        !row.blocked &&
        !exhausted &&
        job.reviewerId !== w.me._id &&
        (!row.issue.assigneeId || row.issue.assigneeId === w.me._id) && (
          <Button size="sm" disabled={busy} onClick={() => void act(() => claim(args))}>
            Claim attempt
          </Button>
        )}
      {canEdit && job.state === 'working' && mine && (
        <form
          className="space-y-2"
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
          <Button type="submit" size="sm" disabled={busy}>
            Submit for review
          </Button>
        </form>
      )}
      {canEdit && human && !closed && (
        <div className="space-y-2">
          <Textarea
            aria-label={`Review note ${row.key}`}
            placeholder="Review findings or recovery reason"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={2000}
          />
          <div className="flex flex-wrap gap-2">
            {job.state === 'in_review' && job.reviewerId === w.me._id && !mine && (
              <>
                <Button
                  size="sm"
                  disabled={busy || !note.trim()}
                  onClick={() => void act(() => review({ ...args, accept: true, note }))}
                >
                  Accept result
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy || !note.trim()}
                  onClick={() => void act(() => review({ ...args, accept: false, note }))}
                >
                  Request changes
                </Button>
              </>
            )}
            {job.state === 'working' && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !note.trim()}
                onClick={() => void act(() => recover({ ...args, cancel: false, note }))}
              >
                Recover expired attempt
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy || !note.trim()}
              onClick={() => void act(() => recover({ ...args, cancel: true, note }))}
            >
              Cancel job
            </Button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </Card>
  );
}
