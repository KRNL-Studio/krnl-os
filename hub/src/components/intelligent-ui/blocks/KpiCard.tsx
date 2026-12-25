import { type ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Spark } from '../draw/Land';
import { Meter } from '../draw/parts';
import { resolveKpi, type KpiData } from '../resolve';
import type { KpiCardBlock } from '../schema';
import { BlockData } from './BlockData';
import { Figure } from './BlockFrame';

/** The dots a number is reached with. */
const DOTS = 12;

/** One big number, how it compares, and how near it is to a target or a cap. Near and over a cap it changes colour: orange is only for what waits on you. */
export function KpiCard({ block }: { block: KpiCardBlock }) {
  return (
    <BlockData block={block} resolve={resolveKpi}>
      {(data, repairs) => <Kpi block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

function Kpi({ block, data, repairs }: { block: KpiCardBlock; data: KpiData; repairs: ReactNode }) {
  const { cap, target } = data;
  const value = data.value !== null && Number.isFinite(data.value) ? data.value : 0;
  const trend = data.trend?.filter((v): v is number => v !== null);
  return (
    <section data-ui-block="kpi_card" data-block-id={block.id} className="ui-block">
      <div className="ui-kpi">
        <h3>{data.title}</h3>
        <Figure value={data.formatted} unit={data.value === null ? undefined : data.unit} note={data.note || data.caption} />
        {trend && trend.length > 4 && trend.some((v) => v !== 0) && <Spark values={trend} />}
        {target && (
          <div className="ui-reach" data-target>
            {/* The dots stay on their scale. The exact figure, past the target or below zero, is in the words a screen reader gets. */}
            <Meter label={`${data.title} against ${target.label}`} value={value} of={target.value} dots={DOTS} says={`${data.formatted} of ${target.label}`} />
            <p>
              <span>{target.label}</span>
              <span>{target.words}</span>
            </p>
          </div>
        )}
        {cap && (
          <div className="ui-reach" data-cap-state={cap.state}>
            <Meter label={`${data.title} against ${cap.label.toLowerCase()}`} value={value} of={cap.value} dots={DOTS} says={`${data.formatted} of ${cap.formatted}`} />
            <p>
              <span>
                {cap.state !== 'ok' && <TriangleAlert aria-hidden />}
                {cap.state === 'breach' ? `Over ${cap.label.toLowerCase()}` : cap.state === 'warning' ? `Near ${cap.label.toLowerCase()}` : cap.label} {cap.formatted}
              </span>
              <span>{cap.remaining}</span>
            </p>
          </div>
        )}
        {repairs}
      </div>
    </section>
  );
}
