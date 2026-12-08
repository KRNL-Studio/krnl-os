import { useCallback, useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';

type JobId = Id<'issueBulkJobs'>;

/** A scheduled step that throws is not tried again, so a job this quiet has stopped. */
const STALLED_MS = 2 * 60_000;

const count = (n: number) => n.toLocaleString('en-IN');

/** A bulk change going on in the background (KOB-153). It lives on the page, so clearing the selection does not lose
 *  it. The bar says how far it has got, and the result comes as a toast with one Undo for the whole change. */
export function useBulkJob() {
  const { workspace } = useWorkspace();
  const workspaceId = workspace._id;
  const [jobId, setJobId] = useState<JobId | null>(null);
  const job = useQuery(api.issueBulk.job, jobId ? { workspaceId, jobId } : 'skip');
  const undoJob = useMutation(api.issueBulk.undoJob);

  const putBack = useCallback(
    (id: JobId) => void undoJob({ workspaceId, jobId: id }).then(setJobId, (e) => toast.error(errorText(e))),
    [undoJob, workspaceId],
  );

  useEffect(() => {
    if (!jobId || !job?.finished) return;
    setJobId(null);
    if (job.kind === 'undo') {
      const later = job.kept ? ` ${count(job.kept)} later ${job.kept === 1 ? 'change' : 'changes'} kept.` : '';
      toast.success(
        `Undone.${later}`,
        job.skipped ? { description: `Skipped ${count(job.skipped)} you can't edit.` } : undefined,
      );
      return;
    }
    const n = `Updated ${count(job.updated)} ${job.updated === 1 ? 'issue' : 'issues'}`;
    toast.success(job.skipped ? `${n}, skipped ${count(job.skipped)} you can't edit` : n, {
      action: job.updated ? { label: 'Undo', onClick: () => putBack(jobId) } : undefined,
    });
  }, [job, jobId, putBack]);

  useEffect(() => {
    if (!jobId || !job || job.finished) return;
    const stalled = () => {
      if (Date.now() - job.updatedAt < STALLED_MS) return;
      setJobId(null);
      toast.error(`Stopped after ${count(job.processed)} of ${count(job.total)}`, {
        description: 'What it changed stays changed. Select what is left and try again.',
      });
    };
    const tick = setInterval(stalled, 15_000);
    return () => clearInterval(tick);
  }, [job, jobId]);

  return { job: jobId ? (job ?? null) : null, starting: !!jobId && !job, follow: setJobId };
}

/** Where the selection bar sits, for as long as a job goes on. */
export function BulkJobBar({ job }: { job: { kind: 'update' | 'undo'; processed: number; total: number } | null }) {
  const doing = job?.kind === 'undo' ? 'Putting back' : 'Updating';
  return (
    <div className="selection-bar" role="status" aria-live="polite">
      <span className="selection-count tabular-nums">
        {job ? `${doing} ${count(job.processed)} of ${count(job.total)}…` : 'Starting…'}
      </span>
    </div>
  );
}
