// Review rounds on an issue (KOB-125): who reviewed what, the verdict, and the findings that stay open on the issue.
// The project limits the rounds; past the limit a person can allow one more.
import { useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Link } from 'react-router';
import { formatDistanceToNowStrict } from 'date-fns';
import { Plus, X } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Doc, Id } from '../../convex/_generated/dataModel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { OptionSelect } from '@/components/OptionSelect';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** "Review round 2 of 2 · 1 blocking", as the issue page and the issues list say it. */
export function reviewSummary(review: NonNullable<Doc<'issues'>['review']>, allowed: number) {
  const where = `Review round ${review.round} of ${Math.max(allowed, review.round)}`;
  if (review.blocking) return `${where} · ${review.blocking} blocking`;
  return `${where} · ${review.verdict === 'approve' ? 'approved' : 'changes asked for'}`;
}

/** The issue's latest round on a list row or card. Nothing for an issue never reviewed. */
export function ReviewChip({
  issue,
  maxRounds,
  className,
}: {
  issue: Doc<'issues'>;
  maxRounds: number;
  className?: string;
}) {
  if (!issue.review) return null;
  return (
    <Badge tone={issue.review.blocking ? 'blocked' : 'neutral'} className={cn('font-normal', className)}>
      {reviewSummary(issue.review, maxRounds + (issue.extraRounds ?? 0))}
    </Badge>
  );
}

export function IssueReviews({ issueId, issuesPath }: { issueId: Id<'issues'>; issuesPath: string }) {
  const data = useQuery(api.reviews.list, { issueId });
  const allowRound = useMutation(api.reviews.allowRound);
  const promote = useMutation(api.reviews.promote);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!data || (!data.rounds.length && !data.canRecord)) return null;
  const { rounds, canRecord, canDecide } = data;
  const allowed = data.maxRounds + data.extraRounds;
  const latest = rounds[rounds.length - 1];
  const atLimit = rounds.length >= allowed;

  const run = async (what: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await what();
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mt-8" aria-label="Reviews">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="text-base font-semibold">Reviews</h2>
        <p className="text-sm text-muted-foreground">
          {latest
            ? reviewSummary(
                {
                  round: latest.round,
                  verdict: latest.verdict,
                  blocking: latest.findings.filter((f) => f.blocking).length,
                },
                allowed,
              )
            : `None yet. This project allows ${count(data.maxRounds, 'round')}.`}
        </p>
        <div className="ml-auto flex gap-1">
          {canDecide && atLimit && (
            <Button
              variant="ghost"
              size="xs"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const extra = await allowRound({ issueId });
                  toast.success(`Round ${data.maxRounds + extra} allowed`);
                })
              }
            >
              <Plus /> Allow one more round
            </Button>
          )}
          {canRecord && !atLimit && (
            <Button variant="ghost" size="xs" aria-haspopup="dialog" onClick={() => setRecording(true)}>
              <Plus /> Record a round
            </Button>
          )}
        </div>
      </div>
      {rounds.length > 0 && (
        <ol className="space-y-4">
          {rounds.map((r) => (
            <li key={r._id} className="space-y-2">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base">
                <span className="font-medium">Round {r.round}</span>
                <Badge tone={r.verdict === 'approve' ? 'done' : 'orange'}>
                  {r.verdict === 'approve' ? 'Approved' : 'Changes asked for'}
                </Badge>
                <span className="min-w-0 text-sm text-muted-foreground">
                  {r.reviewer}
                  {r.model && ` (${r.model})`}
                  {r.pr && ` · ${r.pr}`}
                  {r.commit && (
                    <>
                      {' '}
                      · <code className="text-xs">{r.commit.slice(0, 7)}</code>
                    </>
                  )}
                  {' · '}
                  {formatDistanceToNowStrict(r.at, { addSuffix: true })}
                </span>
              </div>
              {r.findings.length > 0 && (
                <Card render={<ul />} variant="list" aria-label={`Findings of round ${r.round}`}>
                  {r.findings.map((f, i) => (
                    <li key={i} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2 text-base">
                      <p className="min-w-0 flex-1 break-words whitespace-pre-wrap">{f.text}</p>
                      <span className="flex shrink-0 items-center gap-2">
                        {f.blocking && <Badge tone="blocked">Blocking</Badge>}
                        {f.issueId ? (
                          <Link
                            to={`${issuesPath}/${f.issueId}`}
                            className="font-mono text-xs text-muted-foreground hover:text-foreground"
                          >
                            {f.issueKey ?? 'Issue'}
                          </Link>
                        ) : (
                          canDecide && (
                            <Button
                              variant="ghost"
                              size="xs"
                              disabled={busy}
                              aria-label={`Make an issue: ${f.text.length > 60 ? `${f.text.slice(0, 59)}…` : f.text}`}
                              onClick={() =>
                                void run(async () => {
                                  const made = await promote({ reviewId: r._id, index: i });
                                  toast.success(`${made.key} created`);
                                })
                              }
                            >
                              Make an issue
                            </Button>
                          )
                        )}
                      </span>
                    </li>
                  ))}
                </Card>
              )}
            </li>
          ))}
        </ol>
      )}
      {data.blocking.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          Only these findings block in this project: {data.blocking.join('; ')}.
        </p>
      )}
      {canRecord && (
        <RecordRound
          key={rounds.length}
          issueId={issueId}
          round={rounds.length + 1}
          allowed={allowed}
          blockingKinds={data.blocking}
          open={recording}
          onOpenChange={setRecording}
        />
      )}
    </section>
  );
}

type Finding = { text: string; blocking: boolean };

function RecordRound({
  issueId,
  round,
  allowed,
  blockingKinds,
  open,
  onOpenChange,
}: {
  issueId: Id<'issues'>;
  round: number;
  allowed: number;
  blockingKinds: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const add = useMutation(api.reviews.add);
  const [reviewer, setReviewer] = useState('');
  const [model, setModel] = useState('');
  const [pr, setPr] = useState('');
  const [commit, setCommit] = useState('');
  const [verdict, setVerdict] = useState<'approve' | 'changes'>('changes');
  const [findings, setFindings] = useState<Finding[]>([{ text: '', blocking: false }]);
  const [busy, setBusy] = useState(false);
  const kept = findings.filter((f) => f.text.trim());
  const approvesWithBlocking = verdict === 'approve' && kept.some((f) => f.blocking);
  const edit = (i: number, patch: Partial<Finding>) =>
    setFindings((all) => all.map((f, j) => (j === i ? { ...f, ...patch } : f)));

  const submit = async () => {
    if (busy || approvesWithBlocking) return;
    setBusy(true);
    try {
      const r = await add({
        issueId,
        reviewer: reviewer.trim() || undefined,
        model: model.trim() || undefined,
        pr: pr.trim() || undefined,
        commit: commit.trim() || undefined,
        verdict,
        findings: kept,
      });
      toast.success(`Round ${r.round} of ${r.of} recorded`);
      onOpenChange(false);
    } catch (e) {
      toast.error(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              Record review round {round} of {allowed}
            </DialogTitle>
            <DialogDescription>Who reviewed what, the verdict, and what they found.</DialogDescription>
          </DialogHeader>
          <div className="my-4 max-h-[60vh] space-y-3 overflow-y-auto pr-1">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="review-reviewer">Reviewer</Label>
                <Input
                  id="review-reviewer"
                  value={reviewer}
                  onChange={(e) => setReviewer(e.target.value)}
                  placeholder="You"
                  maxLength={100}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="review-model">Model</Label>
                <Input
                  id="review-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  placeholder="For example gpt-5-codex"
                  maxLength={100}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="review-pr">Pull request</Label>
                <Input
                  id="review-pr"
                  value={pr}
                  onChange={(e) => setPr(e.target.value)}
                  placeholder="#187 or a link"
                  maxLength={300}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="review-commit">Commit</Label>
                <Input
                  id="review-commit"
                  value={commit}
                  onChange={(e) => setCommit(e.target.value)}
                  placeholder="ed3eed9"
                  maxLength={64}
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label htmlFor="review-verdict">Verdict</Label>
              <OptionSelect
                id="review-verdict"
                className="w-full sm:w-56"
                value={verdict}
                onChange={(v) => setVerdict(v as 'approve' | 'changes')}
                options={[
                  { value: 'changes', label: 'Changes asked for' },
                  { value: 'approve', label: 'Approved' },
                ]}
              />
            </div>
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Findings</legend>
              {findings.map((f, i) => (
                <div key={i} className="flex items-start gap-2">
                  <Textarea
                    aria-label={`Finding ${i + 1}`}
                    value={f.text}
                    onChange={(e) => edit(i, { text: e.target.value })}
                    rows={2}
                    placeholder="What they found"
                    className="min-h-14 flex-1"
                  />
                  <label className="flex h-9 shrink-0 items-center gap-1.5 text-sm">
                    <Checkbox
                      checked={f.blocking}
                      onCheckedChange={(blocking) => edit(i, { blocking })}
                    />
                    {/* The label names the box, so it says which finding here rather than in an aria-label. */}
                    <span className="sr-only">Finding {i + 1}: </span>
                    Blocking
                  </label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove finding ${i + 1}`}
                    onClick={() =>
                      setFindings((all) =>
                        all.length === 1 ? [{ text: '', blocking: false }] : all.filter((_, j) => j !== i),
                      )
                    }
                  >
                    <X />
                  </Button>
                </div>
              ))}
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setFindings((all) => [...all, { text: '', blocking: false }])}
              >
                <Plus /> Add a finding
              </Button>
              {blockingKinds.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  Mark a finding blocking only for: {blockingKinds.join('; ')}.
                </p>
              )}
            </fieldset>
            {approvesWithBlocking && (
              <p role="alert" className="text-sm text-destructive">
                A round that approves has no blocking findings. Choose Changes asked for, or untick Blocking.
              </p>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || approvesWithBlocking}>
              {busy ? 'Recording…' : 'Record round'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
