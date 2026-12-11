import { useRef, useState } from 'react';
import { Unlink } from 'lucide-react';
import { OptionSelect } from '@/components/OptionSelect';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import type { BindingRepair, BrokenBinding } from '../resolve';

function explain(b: BrokenBinding): string {
  const where = b.databaseName ?? 'its database';
  if (b.reason === 'database_missing') return 'The database this block reads from was deleted, or you no longer have access to it.';
  if (b.reason === 'property_incompatible')
    return `${b.propertyName ?? 'This property'} in ${where} is now a ${b.propertyType ?? 'different'} property, so it no longer fits as ${b.role.toLowerCase()}.`;
  return `The ${b.role.toLowerCase()} property was deleted from ${where}.`;
}

/** A repair may return its save, so the card can hold the button until it ends. */
type OnRepair = (repair: BindingRepair) => void | Promise<unknown>;

function RepairRow({ binding, onRepair }: { binding: BrokenBinding; onRepair?: OnRepair }) {
  const [choice, setChoice] = useState(binding.replacements[0]?.propertyId ?? '');
  // A second click while the first save runs would send the same page version again, which the server refuses.
  const saving = useRef(false);
  const [busy, setBusy] = useState(false);
  const run = (repair: BindingRepair) => {
    if (!onRepair || saving.current) return;
    saving.current = true;
    setBusy(true);
    void Promise.resolve()
      .then(() => onRepair(repair))
      .catch(() => {})
      .finally(() => {
        saving.current = false;
        setBusy(false);
      });
  };
  const effectiveChoice = binding.replacements.some((r) => r.propertyId === choice)
    ? choice
    : (binding.replacements[0]?.propertyId ?? '');
  const canRepair = !!onRepair && binding.replacements.length > 0 && effectiveChoice !== '';
  return (
    <li className="flex flex-col gap-2 py-2 first:pt-0 last:pb-0" data-repair-path={binding.path.join('.')}>
      <p className="text-sm text-foreground">{explain(binding)}</p>
      {binding.propertyId && binding.reason === 'property_missing' && (
        <p className="font-mono text-2xs text-muted-foreground">{binding.propertyId}</p>
      )}
      {binding.replacements.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <OptionSelect
            size="sm"
            aria-label={`Replacement for ${binding.role.toLowerCase()}`}
            className="w-48"
            value={effectiveChoice}
            onChange={setChoice}
            disabled={!onRepair || busy}
            options={binding.replacements.map((r) => ({ value: r.propertyId, label: r.name }))}
          />
          {canRepair && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => run({ blockId: binding.blockId, path: binding.path, propertyId: effectiveChoice })}
            >
              Use this property
            </Button>
          )}
        </div>
      )}
      {binding.reason !== 'database_missing' && binding.replacements.length === 0 && (
        <p className="text-xs text-muted-foreground">No property in {binding.databaseName ?? 'this database'} fits here yet.</p>
      )}
    </li>
  );
}

/**
 * Shown in place of a block (or above it, for an optional binding) when the schema moved under it:
 * a deleted database or property, or one whose type changed. Calm, not an error: it says what broke and
 * offers the properties that fit instead.
 */
export function RepairBindingCard({
  broken,
  title,
  onRepair,
  inline = false,
}: {
  broken: BrokenBinding[];
  title?: string;
  onRepair?: OnRepair;
  /** An optional binding: the block still renders below. */
  inline?: boolean;
}) {
  if (!broken.length) return null;
  return (
    <Card data-ui-repair className={cn('flex flex-col gap-3', inline ? 'bg-raised p-3' : 'p-4')}>
      <div className="flex items-center gap-2">
        <Unlink className="size-4 text-muted-foreground" aria-hidden />
        <h3 className="text-sm font-medium">{inline ? 'Some fields are hidden' : 'Repair binding'}</h3>
        {title && !inline && <span className="min-w-0 truncate text-sm text-muted-foreground">{title}</span>}
      </div>
      <ul className="flex flex-col divide-y divide-border">
        {broken.map((b) => (
          <RepairRow key={b.path.join('.')} binding={b} onRepair={onRepair} />
        ))}
      </ul>
    </Card>
  );
}
