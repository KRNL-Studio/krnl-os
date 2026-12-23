import { useMemo } from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveBoard } from '../resolve';
import type { BoardViewBlock } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';
import { DatabaseMeta, RowName, Tags } from './RowParts';
import { toneFor } from './optionTone';

/** Cards in columns by a select or status property. A card opens its row. */
export function BoardView({ block }: { block: BoardViewBlock }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveBoard(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  return (
    <BlockFrame
      blockId={block.id}
      kind="board_view"
      title={data.title ?? data.databaseName}
      meta={
        <DatabaseMeta databaseId={block.databaseId} name={data.databaseName}>
          {`By ${data.groupName.toLowerCase()}`}
        </DatabaseMeta>
      }
    >
      {r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />}
      {data.columns.length === 0 ? (
        <EmptyLine>No rows match.</EmptyLine>
      ) : (
        <div className="-mx-4 flex gap-3 overflow-x-auto overscroll-x-contain px-4 pb-1">
          {data.columns.map((col) => (
            <section key={col.key} aria-label={col.label} className="flex w-60 shrink-0 flex-col gap-2 rounded-lg bg-raised p-2">
              <header className="flex items-center justify-between gap-2 px-1">
                <Badge tone={col.key === '__empty' ? 'neutral' : toneFor(col.color)}>{col.label}</Badge>
                <span className="font-mono text-2xs text-muted-foreground">{col.cards.length}</span>
              </header>
              {col.cards.map((card) => (
                <article key={card.id} data-row-id={card.id} className="relative flex flex-col gap-1 rounded-md border bg-card p-2.5">
                  <RowName covers databaseId={block.databaseId} rowId={card.id} className="text-sm font-medium text-foreground">
                    {card.title}
                  </RowName>
                  {card.fields.map((f) => (
                    <div key={f.propertyId} className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="shrink-0">{f.name}</span>
                      <span className={cn('min-w-0 truncate text-foreground', f.numeric && 'font-mono')}>
                        {f.tags?.length ? <Tags tags={f.tags} /> : f.text}
                      </span>
                    </div>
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
