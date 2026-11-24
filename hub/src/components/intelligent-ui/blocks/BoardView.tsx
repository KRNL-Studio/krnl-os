import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { useIntelligentUi } from '../context';
import { resolveBoard } from '../resolve';
import type { BoardViewBlock } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';
import { toneFor } from './optionTone';

/** Cards in columns by a select or status property, read only. */
export function BoardView({ block }: { block: BoardViewBlock }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveBoard(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  return (
    <BlockFrame blockId={block.id} kind="board_view" title={data.title ?? data.databaseName} meta={`By ${data.groupName.toLowerCase()}`}>
      {r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />}
      {data.columns.length === 0 ? (
        <EmptyLine>No rows match.</EmptyLine>
      ) : (
        <div className="-mx-4 flex gap-3 overflow-x-auto overscroll-x-contain px-4 pb-1">
          {data.columns.map((col) => (
            <section key={col.key} aria-label={col.label} className="flex w-60 shrink-0 flex-col gap-2 rounded-lg bg-muted/50 p-2">
              <header className="flex items-center justify-between gap-2 px-1">
                <Badge tone={col.key === '__empty' ? 'neutral' : toneFor(col.color)}>{col.label}</Badge>
                <span className="font-mono text-2xs text-muted-foreground">{col.cards.length}</span>
              </header>
              {col.cards.map((card) => (
                <article key={card.id} data-row-id={card.id} className="flex flex-col gap-1 rounded-md border bg-card p-2.5">
                  <p className="text-sm font-medium text-foreground">{card.title}</p>
                  {card.fields.map((f) => (
                    <p key={f.propertyId} className="flex justify-between gap-2 text-xs text-muted-foreground">
                      <span className="truncate">{f.name}</span>
                      <span className="truncate font-mono text-foreground">{f.text}</span>
                    </p>
                  ))}
                </article>
              ))}
            </section>
          ))}
        </div>
      )}
    </BlockFrame>
  );
}
