/** Whether a claimed run still holds its device. A quiet runner never releases a hold. */
export function heldRun(run: { status?: unknown; releasedAt?: unknown; releaseHash?: unknown; retained?: unknown; endedAt?: unknown }) {
  return run.status !== 'queued' && !run.releasedAt && (!!run.releaseHash || !!run.retained || !run.endedAt);
}
