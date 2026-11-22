import { Button } from '@/components/ui/button';

export type WorkDecision = 'mark_done' | 'do_not_retry';

export type RecoveredWork = {
  epoch: number;
  items: Array<{ index: number; kind: string; decision: WorkDecision | null }>;
};

export function RecoveredWorkReview({ work, busy, onNote }: {
  work: RecoveredWork;
  busy: boolean;
  onNote: (index: number, decision: WorkDecision) => void;
}) {
  return (
    <section className="space-y-3" aria-label="Work from lost devices">
      <p className="font-medium">Work from lost devices</p>
      <p>Work recorded only on the lost devices after the last checkpoint is gone. Review what may have been unfinished.</p>
      <p>Automatic execution is still paused. Resuming it requires a verified retirement record from the previous authority.</p>
      {work.items.length === 0 ? <p>No unfinished work was recorded in this checkpoint.</p> : (
        <ul className="space-y-3">
          {work.items.map((item) => (
            <li key={item.index} className="space-y-2 rounded-md border p-3">
              <p><strong>{item.kind}</strong> may have run on the lost device.</p>
              {item.decision === 'mark_done' && <p>Marked as done.</p>}
              {item.decision === 'do_not_retry' && <p>Marked to skip any retry.</p>}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={busy} onClick={() => onNote(item.index, 'mark_done')}>Mark as done</Button>
                <Button variant="outline" disabled={busy} onClick={() => onNote(item.index, 'do_not_retry')}>Do not retry</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
