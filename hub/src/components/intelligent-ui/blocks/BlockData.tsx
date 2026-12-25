import { useMemo, useState, type ReactNode } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { useIntelligentUi } from '../context';
import type { UiDataSource } from '../answers';
import type { Resolved } from '../resolve';
import type { ResolveContext } from '../values';
import { RepairBindingCard } from './RepairBindingCard';

/**
 * Turns a block into what it draws, once, whatever kind of block it is: a skeleton until its first answers are in, a
 * repair card when a binding it needs is gone, and the block itself otherwise. While a changed question is on its way
 * the block keeps what it last drew.
 */
export function BlockData<B extends { title?: string }, T>({
  block,
  resolve,
  children,
}: {
  block: B;
  resolve: (block: B, source: UiDataSource, ctx: ResolveContext) => Resolved<T>;
  /** Draws the data. `repairs` names optional bindings that are gone, to show inside the block. */
  children: (data: T, repairs: ReactNode) => ReactNode;
}) {
  const env = useIntelligentUi();
  const now = useMemo(() => resolve(block, env.data, env.resolve), [resolve, block, env.data, env.resolve]);
  const [held, setHeld] = useState(now);
  if (now.status !== 'loading' && held !== now) setHeld(now);
  const r = now.status === 'loading' ? held : now;
  if (r.status === 'loading') return <Skeleton data-block-loading className="h-full min-h-24 w-full rounded-xl" />;
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  return children(r.data, r.warnings.length > 0 && <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />);
}
