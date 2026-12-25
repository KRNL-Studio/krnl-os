import { useServerReason } from '@/components/serverAction';
import { aiName } from '@/lib/aiName';
import { useState } from 'react';
import { useMutation } from 'convex/react';
import { Link } from 'react-router';
import { past, shortAgo } from '@/lib/dates';
import { Clock, ScrollText, Square } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { ListRow } from '@/components/ui/list-row';
import type { MenuItemSpec } from '@/components/ui/context-menu';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { rowAction } from '@/lib/labels';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SelectionDock } from '@/components/SelectionBar';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { useWorkspace } from '@/shell/workspace';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { errorText } from '@/lib/errors';
import { manyToast, plural } from '@/lib/selection';
import { askOf, elapsed, glyphOf, isLive, stepOf, type Run } from './model';

// How many times a chain of agents may hand off (convex/runs.ts, MAX_HANDOFFS).
const MAX_HANDOFFS = 3;

const STATUS: Record<Run['run']['status'], string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Stopped',
};

/** Where a run is, as one line: its device or why it waits, who asked, and when. */
function where(r: Run): string {
  const { run } = r;
  const place = run.device ?? ((run.status === 'queued' && run.waiting) || 'Waiting for its device');
  return place;
}

export type RunRowProps = {
  r: Run;
  now: number;
  canUse: boolean;
  current?: boolean;
  selected?: boolean;
  onSelectedChange?: (value: boolean, range: boolean) => void;
  onDetails: () => void;
};

/**
 * One run on the Agents page (spec 7, Agents): a two-line row. Running rows lead with the moving cell glyph, show the
 * agent, the step it is on and the time it has run, in mono. Queued rows lead with a clock and say why they wait.
 * Finished rows keep a still glyph, red when the run failed. Output, details and Stop are in the row's menu.
 */
export function RunRow({ r, now, canUse, current, selected, onSelectedChange, onDetails }: RunRowProps) {
  const reason = useServerReason();
  const cancel = useMutation(api.runs.cancel);
  const { run } = r;
  const live = isLive(run);
  const ask = askOf(run);
  const stop = () => void cancel({ runId: run._id }).catch((e) => toast.error(errorText(e)));
  const menu: MenuItemSpec[] = [
    { id: 'details', label: run.tail ? 'Show output' : 'Show details', icon: ScrollText, onSelect: onDetails },
    ...(canUse && live
      ? [{ separator: true } as const, { id: 'stop', why: reason, label: 'Stop run', icon: Square, danger: true, onSelect: stop }]
      : []),
  ];
  const lead =
    run.status === 'queued' ? (
      <Clock key="g" aria-label="Queued" className="size-3.5 text-faint-foreground" />
    ) : (
      <AgentGlyph key="g" state={glyphOf(run.status)} label={STATUS[run.status]} />
    );
  const secondary =
    run.status === 'running' ? (stepOf(run) ?? ask) : run.status === 'queued' ? `${where(r)} · ${ask}` : ask;
  const trailing =
    run.status === 'running' ? (
      <span key="t" className="font-mono">
        {elapsed(now - (run.startedAt ?? run._creationTime))}
      </span>
    ) : (
      <span key="t" className="whitespace-nowrap">
        {shortAgo(run.endedAt ?? run._creationTime, now)}
      </span>
    );
  return (
    <ListRow
      title={aiName(r.agent.name)}
      titleWeight={500}
      meta={
        run.status === 'failed' || run.status === 'cancelled'
          ? STATUS[run.status]
          : run.status === 'running' && run.device
            ? run.device
            : undefined
      }
      secondary={run.attribution ? `${run.attribution} · ${secondary}` : secondary}
      lead={[lead]}
      trailing={[trailing]}
      current={current}
      selected={selected}
      checkLabel={rowAction('Select', `${aiName(r.agent.name)}, ${ask}`)}
      onSelectedChange={canUse && live ? onSelectedChange : undefined}
      onOpen={onDetails}
      menu={menu}
      menuLabel={`Actions for ${aiName(r.agent.name)}'s run`}
      className="agent-run-row"
    />
  );
}

/**
 * All that a run printed. The list sends only the end of a long output once its run has ended (`tailCut`), so the whole
 * is asked for here. An older core sends it whole and marks nothing.
 */
function useOutput(run: Run['run']): { text?: string; note?: string } {
  const cut = !!run.tailCut;
  const asked = useOptionalQuery(api.runs.output, cut ? { runId: run._id } : 'skip');
  const late = useSkeletonDelay(cut && asked.status === 'loading');
  // A run can end while its output is being read. What is on the screen stays until the whole is here.
  const [seen, setSeen] = useState<string>();
  const whole = cut ? asked.status === 'ok' ? (asked.value?.tail ?? undefined) : undefined : run.tail;
  if (whole !== undefined && whole !== seen) setSeen(whole);
  const text = whole ?? seen ?? run.tail;
  if (!cut || whole !== undefined || (seen && run.tail && seen.endsWith(run.tail))) return { text };
  if (asked.status === 'loading') return { text, note: late ? 'The rest of this output is on its way.' : undefined };
  return { text, note: 'The rest of this output could not be loaded.' };
}

/** A run's whole story: what it was asked, where it ran, who asked, the chain it is part of, and its output. */
export function RunDetails({ r, onClose }: { r: Run; onClose: () => void }) {
  const { run } = r;
  const output = useOutput(run);
  const facts = [
    STATUS[run.status],
    where(r),
    `${run.attribution ?? `asked by ${r.requestedBy}`} ${past(run._creationTime)}`,
    r.resumed && 'continues its conversation',
    run.exit !== undefined && `exit ${run.exit}`,
  ].filter((x): x is string => !!x);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {run.status !== 'queued' && <AgentGlyph state={glyphOf(run.status)} />}
            {aiName(r.agent.name)}
          </DialogTitle>
        </DialogHeader>
        <p className="text-xs text-subtle-foreground">{facts.join(' · ')}</p>
        {!!run.depth && (
          <p className="text-xs text-subtle-foreground">
            Handed off by {r.requestedBy}
            {run.parentRunId && (
              <>
                {' '}
                from{' '}
                <Link
                  className="text-foreground underline-offset-2 hover:underline"
                  to={{ search: `?run=${run.parentRunId}` }}
                  onClick={onClose}
                >
                  its run
                </Link>
              </>
            )}{' '}
            · hand-off {run.depth} of {MAX_HANDOFFS}
          </p>
        )}
        <p className="text-base whitespace-pre-wrap">{askOf(run)}</p>
        {output.text && (
          <pre className="max-h-80 overflow-auto rounded-lg bg-raised p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
            {output.text}
          </pre>
        )}
        {output.note && (
          <p role="status" className="text-xs text-subtle-foreground">
            {output.note}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Stop for the ticked runs (KOB-147), after one confirm: waiting ones never start, going ones stop where they are. */
export function RunsBar({ chosen, onClear }: { chosen: Run[]; onClear: () => void }) {
  const w = useWorkspace();
  const cancelMany = useMutation(api.runs.cancelMany);
  // Which runs the dialog is about, fixed when Stop is pressed.
  const [stopping, setStopping] = useState<{ runs: Run[]; open: boolean } | null>(null);
  return (
    <>
      {chosen.length > 0 && (
        <SelectionDock
          count={chosen.length}
          label="Selected runs"
          onClear={onClear}
          actions={[
            {
              id: 'stop',
              label: 'Stop',
              icon: Square,
              danger: true,
              onSelect: () => setStopping({ runs: chosen, open: true }),
            },
          ]}
        />
      )}
      <ConfirmDialog
        open={!!stopping?.open}
        onOpenChange={(open) => !open && setStopping((s) => s && { ...s, open: false })}
        title={`Stop ${plural(stopping?.runs.length ?? 0, 'run')}?`}
        description="Queued runs never start, and running ones stop where they are. Whoever asked is told."
        confirmLabel="Stop"
        destructive
        onConfirm={async () => {
          if (!stopping) return;
          try {
            const r = await cancelMany({ workspaceId: w.workspace._id, runIds: stopping.runs.map((x) => x.run._id) });
            const nameOf = (id: string) => {
              const run = stopping.runs.find((x) => x.run._id === id);
              return run ? `${aiName(run.agent.name)} (${past(run.run._creationTime)})` : 'one';
            };
            manyToast(r, r.done ? `${plural(r.done, 'run')} stopped` : 'No runs stopped', nameOf);
            onClear();
          } catch (e) {
            toast.error(errorText(e));
          }
        }}
      />
    </>
  );
}
