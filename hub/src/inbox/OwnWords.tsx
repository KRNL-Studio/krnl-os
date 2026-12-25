/* eslint-disable react-refresh/only-export-components */
import { useEffect, useId, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { ComposerHandle } from '@/chat/Composer';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { holder } from '@/lib/awake';

/** What was typed and not sent yet, by what it is about, so looking at another thing first loses none of it. */
const unsent = new Map<string, string>();
const stay = holder();
export function useUnsent(key: string) {
  const [text, setText] = useState(() => unsent.get(key) ?? '');
  const change = (next: string) => {
    if (next) unsent.set(key, next);
    else unsent.delete(key);
    stay(unsent.size > 0);
    setText(next);
  };
  return [text, change] as const;
}

/** A few words of one's own, and what they are for. */
export function OwnWords({
  label,
  action,
  text,
  onText,
  onSend,
  onBack,
  most,
  needed,
  still,
  busy,
  box,
}: {
  label: string;
  action: string;
  /** As many letters as the core takes. */
  most: number;
  text: string;
  onText: (text: string) => void;
  onSend: () => void;
  onBack?: () => void;
  /** They cannot be left out. */
  needed?: boolean;
  /** It is a part of the page, so it does not take the keyboard as it comes. */
  still?: boolean;
  /** They are on their way. */
  busy?: boolean;
  box?: Ref<ComposerHandle>;
}) {
  const id = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(box, () => ({ focus: () => field.current?.focus(), setText: onText }));
  useEffect(() => {
    if (!still) field.current?.focus();
  }, [still]);
  return (
    <form
      className="inbox-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && (!needed || text.trim())) onSend();
      }}
    >
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} ref={field} rows={2} maxLength={most} value={text} onChange={(e) => onText(e.target.value)} />
      <div>
        <Button type="submit" disabled={busy || (needed && !text.trim())}>
          {action}
        </Button>
        {onBack && (
          <Button variant="secondary" onClick={onBack}>
            Back
          </Button>
        )}
      </div>
    </form>
  );
}
