import type { ActionButtonBlock } from '../schema';

/**
 * The spec's button variants (schema.ts keeps the names agents already write) as the hub's: an agent's "default" is
 * the page's one ink button, "outline" the secondary, "destructive" the danger fill (docs/design/kernel-ui-spec.md 3.8).
 */
export function buttonVariant(v: ActionButtonBlock['variant']): 'primary' | 'secondary' | 'ghost' | 'danger' {
  if (v === 'outline' || v === 'secondary') return 'secondary';
  if (v === 'ghost') return 'ghost';
  if (v === 'destructive') return 'danger';
  return 'primary';
}
