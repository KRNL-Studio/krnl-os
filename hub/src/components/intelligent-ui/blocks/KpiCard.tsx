import { useMemo } from 'react';
import { TriangleAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveKpi } from '../resolve';
import type { KpiCardBlock } from '../schema';
import { BlockFrame } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';

const barTone = { ok: 'bg-ring', warning: 'bg-warning-fg', breach: 'bg-danger-fg' } as const;
const stateText = { ok: 'text-muted-foreground', warning: 'text-warning-fg', breach: 'text-danger-fg' } as const;

/** One big number. With a cap it shows a progress bar that turns amber near the cap and red past it: orange is only for what waits on you (spec 2.4). */
export function KpiCard({ block }: { block: KpiCardBlock }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveKpi(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  const cap = data.cap;
  // The meter's position stays on its scale (0 to the cap); the exact figure, over the cap or below
  // zero, is in the words a screen reader gets.
  const raw = data.value ?? 0;
  const now = cap ? Math.min(cap.value, Math.max(0, Number.isFinite(raw) ? raw : 0)) : 0;
  const width = cap ? Math.min(100, Math.max(0, Number.isFinite(cap.ratio) ? cap.ratio * 100 : 0)) : 0;
  return (
    <BlockFrame blockId={block.id} kind="kpi_card" title={data.title} wrapTitle>
      {/* The figure is sized by its card, not the window: a long one in a narrow card broke in the middle of the number. */}
      <div className="@container flex flex-1 flex-col justify-end gap-1">
        <output
          data-kpi-value
          className={cn(
            'break-words font-medium leading-none tracking-display text-foreground tabular-nums @sm:text-6xl',
            data.formatted.length > 6 ? 'text-2xl @min-[12rem]:text-4xl' : 'text-4xl',
          )}
        >
          {data.formatted}
        </output>
        <p className="text-xs text-muted-foreground">{data.caption}</p>
      </div>
      {cap && (
        <div className="flex flex-col gap-1.5" data-cap-state={cap.state}>
          <div
            role="meter"
            aria-label={`${data.title} against ${cap.label.toLowerCase()}`}
            aria-valuemin={0}
            aria-valuemax={cap.value}
            aria-valuenow={now}
            aria-valuetext={`${data.formatted} of ${cap.formatted}`}
            className="h-1.5 overflow-hidden rounded-full bg-ink-100"
          >
            <div className={cn('h-full rounded-full transition-[width]', barTone[cap.state])} style={{ width: `${width}%` }} />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className={cn('flex items-center gap-1', stateText[cap.state])}>
              {cap.state !== 'ok' && <TriangleAlert className="size-3" aria-hidden />}
              {cap.state === 'breach' ? `Over ${cap.label.toLowerCase()}` : cap.state === 'warning' ? `Near ${cap.label.toLowerCase()}` : cap.label}
              <span className="font-mono tabular-nums">{cap.formatted}</span>
            </span>
            <span className={cn('font-mono tabular-nums', stateText[cap.state])}>{cap.remaining}</span>
          </div>
        </div>
      )}
      {r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />}
    </BlockFrame>
  );
}
