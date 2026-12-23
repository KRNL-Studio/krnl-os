import { useEffect, useRef, useState } from 'react';
import { TitleField } from '@/components/TitleField';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { keep, readKept } from './kept';

export type Words = { what: string; why: string; by: string };
type Kept = Partial<Words> | null;

const read = (slot: string): Kept => {
  try {
    return JSON.parse(readKept(slot) ?? 'null') as Kept;
  } catch {
    return null;
  }
};
/** Whether something was being written here when the page was left. */
export const isKept = (slot: string) => !!read(slot);

/**
 * What was decided, why, and by whom. Without `open` it is one quiet line until something is written in it, so nothing on the page moves
 * when it is only pressed or left. What is typed stays in this tab until it is saved or let go.
 */
export function DecisionForm({
  slot,
  start,
  open: always = false,
  focus,
  fixed,
  save: label,
  onSave,
  onClose,
}: {
  slot: string;
  start: Words;
  open?: boolean;
  focus?: boolean;
  /** The reason is longer than this form can hold, so it is changed on the decision's own page. */
  fixed?: boolean;
  save: string;
  onSave: (words: Words) => Promise<unknown>;
  onClose?: () => void;
}) {
  const [words, setWords] = useState<Words>(() => ({ ...start, ...read(slot) }));
  const open = always || !!words.what || !!words.why;
  /** A save is on its way. The fields wait for it, as what is typed now would go with it. */
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const what = useRef<HTMLTextAreaElement>(null);
  const why = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (focus) what.current?.focus();
  }, [focus]);

  const write = (change: Partial<Words>) => {
    const next = { ...words, ...change };
    setWords(next);
    setFailed(undefined);
    const same = next.what === start.what && next.why === start.why && next.by === start.by;
    keep(slot, same ? null : JSON.stringify(next));
  };
  const close = () => {
    keep(slot, null);
    setWords(start);
    setFailed(undefined);
    onClose?.();
  };
  const save = async () => {
    if (busy) return;
    if (!words.what.trim()) return what.current?.focus();
    if (!words.why.trim()) {
      setFailed('Say why in a few words, so nobody has to ask again.');
      return why.current?.focus();
    }
    setBusy(true);
    try {
      const typing = document.activeElement instanceof HTMLTextAreaElement;
      await onSave({ what: words.what.trim(), why: words.why.trim(), by: words.by.trim() });
      close();
      // Ready for the next one, for somebody who is typing them.
      if (typing && !always) what.current?.focus();
    } catch (e) {
      setFailed(`Not saved. ${errorText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="decide"
      data-open={open || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || composing(e)) return;
        e.stopPropagation();
        if (e.target instanceof HTMLElement) e.target.blur();
        close();
      }}
    >
      <TitleField
        ref={what}
        className="fact-text font-display"
        aria-label="What was decided"
        placeholder="What was decided?"
        maxLength={200}
        value={words.what}
        readOnly={busy}
        onChange={(e) => write({ what: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composing(e)) (why.current ?? what.current)?.focus();
        }}
      />
      {open && (
        <>
          {fixed ? (
            <p className="fact-said">The reason is longer than fits here. Change it on its page.</p>
          ) : (
            <TitleField
              ref={why}
              className="decide-why"
              aria-label="Why"
              placeholder="Why, in a few words"
              maxLength={1000}
              value={words.why}
              readOnly={busy}
              aria-invalid={failed && !words.why.trim() ? true : undefined}
              onChange={(e) => write({ why: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !composing(e)) void save();
              }}
            />
          )}
          <label className="decide-by">
            <span>Decided by</span>
            <TitleField
              className="decide-name"
              maxLength={120}
              value={words.by}
              readOnly={busy}
              onChange={(e) => write({ by: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !composing(e)) void save();
              }}
            />
          </label>
          {failed && (
            <p className="decide-failed" role="alert">
              {failed}
            </p>
          )}
          <div className="memory-answer">
            <Button type="submit" disabled={busy}>
              {label}
            </Button>
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
          </div>
        </>
      )}
    </form>
  );
}
