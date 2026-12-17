import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** Accept plain digits, groups of three or Indian grouping. A decimal point always starts the fraction. */
export function parseNumber(text: string): number | null {
  const t = text.trim();
  if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?: \d{3})+)(?:\.\d+)?$/.test(t)) return null;
  const n = Number(t.replace(/[ ,]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/** A numeric read, either unset or waiting for the person to confirm a starting value. */
export function SetValueRow({
  readKey,
  label,
  pending,
  onSave,
}: {
  readKey: string;
  label: string;
  pending?: number;
  onSave?: (value: number | null) => void | Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  // A second Save while the first runs would send the same page version again, which the server refuses.
  const saving = useRef(false);
  const cap = readKey === 'hardCap';
  const parsed = parseNumber(text);
  const value = cap && parsed !== null && parsed <= 0 ? null : parsed;
  const wrong = text.trim() !== '' && value === null;

  const close = () => {
    setOpen(false);
    setText('');
  };
  const commit = (amount: number | null) => {
    if (!onSave || saving.current) return;
    saving.current = true;
    setBusy(true);
    void Promise.resolve()
      .then(() => onSave(amount))
      .then(close, () => {})
      .finally(() => {
        saving.current = false;
        setBusy(false);
      });
  };

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (value !== null) commit(value);
  };

  if (pending !== undefined && !open)
    return (
      <div data-confirm-value={readKey} className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
        <p className="min-w-0 text-xs">
          {cap ? 'Starting cap in rupees' : label} · {pending.toLocaleString('en-IN')} (unconfirmed).
          {onSave && (cap ? ' You can change it.' : ' Is this your real balance?')}
        </p>
        {onSave && (
          <div role="group" aria-label={label} className="flex shrink-0 items-center gap-2">
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => commit(pending)}>
              {cap ? 'Confirm' : 'Keep'}
            </Button>
            {cap ? (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen(true)}>Change</Button>
            ) : (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => commit(null)}>Clear</Button>
            )}
          </div>
        )}
      </div>
    );
  if (!open)
    return (
      <div data-set-value={readKey} className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
        <p className="min-w-0 text-xs text-muted-foreground">{label}: not set</p>
        <Button size="sm" variant="secondary" aria-label={`Set ${label.toLowerCase()}`} onClick={() => setOpen(true)}>
          Set
        </Button>
      </div>
    );
  return (
    <form data-set-value={readKey} onSubmit={save} className="flex flex-col gap-1.5 border-t border-border pt-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label={label}
          aria-invalid={wrong || undefined}
          inputMode="decimal"
          autoFocus
          className="w-48"
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={busy}
        />
        <Button type="submit" size="sm" disabled={busy || value === null}>
          Save
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={close} disabled={busy}>
          Cancel
        </Button>
      </div>
      {wrong && <p className="text-xs text-danger-fg">Enter {cap ? 'a positive number' : 'a number'} such as 1850000, 18,50,000 or 12.50.</p>}
    </form>
  );
}
