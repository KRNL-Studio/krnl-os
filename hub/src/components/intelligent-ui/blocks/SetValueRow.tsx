import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

const NUMBER_RE = /^-?(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3}|\d{1,3}(?: \d{3})+)(?:\.\d+)?$/;

function canonicalDecimal(text: string): string {
  const neg = text.startsWith('-');
  const body = neg ? text.slice(1) : text;
  const [mantissa, expPart] = body.toLowerCase().split('e');
  const exp = expPart ? Number(expPart) : 0;
  const [whole, frac = ''] = mantissa.split('.');
  let digits = whole + frac;
  let point = whole.length + exp;
  if (point <= 0) {
    digits = '0'.repeat(-point) + digits;
    point = 0;
  } else if (point > digits.length) {
    digits += '0'.repeat(point - digits.length);
  }
  const intPart = digits.slice(0, point).replace(/^0+/, '') || '0';
  const fracPart = digits.slice(point).replace(/0+$/, '');
  if (intPart === '0' && !fracPart) return '0';
  return `${neg ? '-' : ''}${intPart}${fracPart ? `.${fracPart}` : ''}`;
}

/** Accept plain digits, groups of three or Indian grouping. A decimal point always starts the fraction,
 *  and values that lose precision when converted to a JavaScript number are refused. */
export function parseNumber(text: string): number | null {
  const t = text.trim();
  if (!NUMBER_RE.test(t)) return null;
  const raw = t.replace(/[ ,]/g, '');
  const n = Number(raw);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) return null;
  if (canonicalDecimal(raw) !== canonicalDecimal(String(n))) return null;
  return n === 0 ? 0 : n;
}

/** A numeric read, either unset or waiting for the person to confirm a starting value. */
export function SetValueRow({
  readKey,
  label,
  widgetSlug,
  locale,
  pending,
  onSave,
}: {
  readKey: string;
  label: string;
  widgetSlug?: string;
  locale?: string;
  pending?: number;
  onSave?: (value: number | null) => void | Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  // A second Save while the first runs would send the same page version again, which the server refuses.
  const saving = useRef(false);
  const burnTracker = widgetSlug === 'burn-runway-gauge';
  const cap = burnTracker && readKey === 'hardCap';
  const balance = burnTracker && readKey === 'cashInBank';
  const trimmed = text.trim();
  const parsed = parseNumber(text);
  const value = cap && parsed !== null && parsed <= 0 ? null : parsed;
  const wrong = trimmed !== '' && value === null;
  const imprecise = wrong && parsed === null && NUMBER_RE.test(trimmed);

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
          {cap ? 'Starting cap in rupees' : label} · {pending.toLocaleString(burnTracker ? 'en-IN' : locale)} (unconfirmed).
          {onSave && (cap ? ' You can change it.' : balance ? ' Is this your real balance?' : ' Is this right?')}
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
      {wrong && (
        <p className="text-xs text-danger-fg">
          {imprecise
            ? 'That number cannot be saved accurately. Enter a smaller or shorter number.'
            : `Enter ${cap ? 'a positive number' : 'a number'} such as 1850000, 18,50,000 or 12.50.`}
        </p>
      )}
    </form>
  );
}
