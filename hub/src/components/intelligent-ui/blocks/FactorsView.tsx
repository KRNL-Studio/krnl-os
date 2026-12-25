import { type ReactNode } from 'react';
import { Bar } from '../draw/parts';
import { resolveFactors, type FactorsData } from '../resolve';
import type { FactorsBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame, EmptyLine } from './BlockFrame';

/** What goes together, worked out from the rows themselves: the average with each thing, and without it. */
export function FactorsView({ block }: { block: FactorsBlock }) {
  return (
    <BlockData block={block} resolve={resolveFactors}>
      {(data, repairs) => <Factors block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

function Factors({ block, data, repairs }: { block: FactorsBlock; data: FactorsData; repairs: ReactNode }) {
  const share = (v: number) => (v - data.low) / (data.high - data.low || 1);
  const after = data.after === 1 ? 'The day after' : `${data.after} days after`;
  return (
    <BlockFrame blockId={block.id} kind="factors_block" title={data.title ?? `What goes with ${data.valueName.toLowerCase()}`}>
      {repairs}
      {data.factors.length === 0 ? (
        <EmptyLine>There are not enough rows yet to tell.</EmptyLine>
      ) : (
        <>
          <ul className="ui-bars">
            {data.factors.map((f) => (
              <li key={f.say}>
                <p>
                  <span>{f.say}</span>
                  <b>{f.gap}</b>
                </p>
                <Bar share={share(f.yes)} />
                <Bar share={share(f.no)} tone="quiet" />
              </li>
            ))}
          </ul>
          <p className="ui-note">{data.after ? `${after} one like that, and in grey after any other.` : 'With it, and in grey without it.'}</p>
        </>
      )}
    </BlockFrame>
  );
}
