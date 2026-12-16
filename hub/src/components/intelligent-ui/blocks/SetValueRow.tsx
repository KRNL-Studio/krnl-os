import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/** A number as a person types one: digits with any spaces, commas or underscores between them. Null when it is not. */
export function parseNumber(text: string): number | null {
  const t = text.replace(/[\s,_]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

/**
 * Under a widget, one `value` read nobody has set yet, such as the cash a burn tracker cannot know. "Set" opens a
 * field in place; the page saves the number, and once it is in the page this row goes. Only for those who can
 * change the page.
 */
export function SetValueRow({
  readKey,
  label,
  onSave,
}: {
  readKey: string;
  label: string;
  onSave: (value: number) => void | Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  // A second Save while the first runs would send the same page version again, which the server refuses.
  const saving = useRef(false);
  const value = parseNumber(text);
  const wrong = text.trim() !== '' && value === null;

  const close = () => {
    setOpen(false);
    setText('');
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (value === null || saving.current) return;
    saving.current = true;
    setBusy(true);
    void Promise.resolve()
      .then(() => onSave(value))
      .then(close, () => {})
      .finally(() => {
        saving.current = false;
        setBusy(false);
      });
  };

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
      {wrong && <p className="text-xs text-danger-fg">Enter a number, such as 1850000.</p>}
    </form>
  );
}
