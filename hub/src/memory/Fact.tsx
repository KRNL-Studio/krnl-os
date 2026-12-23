import { useEffect, useEffectEvent, useRef, useState, type CSSProperties, type KeyboardEvent, type Ref } from 'react';
import { ConvexError } from 'convex/values';
import type { AboutLine } from '../../shared/api';
import { TitleField } from '@/components/TitleField';
import { Button } from '@/components/ui/button';
import { MenuMore } from '@/components/ui/menu-area';
import { errorText, toastError } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { usePalest, wearOf } from './fade';
import { takeStrays, unsaved, useUnsaved } from './kept';
import { isNew } from './useAboutMe';
import { checkedSaid, lineSaid, linesOf, listed, uncheckedFor } from './words';

/** Why something was not saved, when there is more to say than to try again. */
const whyNot = (e: unknown) => (e instanceof ConvexError ? `${errorText(e)} ` : '');
const oneLine = (text: string) => text.trim().replace(/\s+/g, ' ');

/** How pale a line is. A line that has just been checked keeps its holes for as long as they take to close. */
export function useInk(confirmedAt: number, now: number) {
  const palest = usePalest();
  const wear = wearOf(confirmedAt, now);
  const [worn, setWorn] = useState(wear > 0);
  if (wear > 0 && !worn) setWorn(true);
  return { wear, ink: worn ? { 'data-worn': '', 'style': { '--pale': `${(palest * wear).toFixed(2)}px`, '--grey': `${Math.round(wear * 100)}%` } as CSSProperties } : {} };
}

/** Enter leaves a line for the next one, and leaving it saves it. */
function onNext(e: KeyboardEvent<HTMLElement>) {
  const next = e.currentTarget.closest('li')?.nextElementSibling?.querySelector('textarea');
  if (next) next.focus();
  else e.currentTarget.blur();
}

/**
 * One line of the person's own page. It is always a field: there is no edit button to find. What is typed is saved on leaving it,
 * and kept here until the core has it. When the line goes while it is being written in (`line` is then missing), what was written
 * is offered as a new one.
 */
export function Fact({
  row,
  place,
  line: given,
  at,
  longest,
  now,
  onHold,
  onChange,
  onRemove,
}: {
  row: string;
  /** Whose lines these are, to keep what is written in them by. */
  place: string;
  line?: AboutLine;
  /** Its place on the page, for its name. */
  at: number;
  longest: number;
  now: number;
  /** Whether something in it is not saved yet. */
  onHold: (row: string, held: boolean) => void;
  /** Saves new words, or the same words again when they still hold. */
  onChange: (change: 'add' | 'replace' | 'confirm', line: string | undefined, text?: string) => Promise<{ line: string | null }>;
  onRemove: (line: AboutLine) => Promise<unknown>;
}) {
  const [last, setLast] = useState(given!);
  if (given && given !== last) setLast(given);
  const line = given ?? last;
  const slot = `${place}.${line.id}`;
  const [unsent] = useState(() => unsaved(slot));
  const { text: draft, failed } = useUnsaved(unsent);
  useEffect(() => unsent.move(slot), [unsent, slot]);
  /** The words the draft began from, to notice when they change under it. */
  const [from, setFrom] = useState(line.text);
  const field = useRef<HTMLTextAreaElement>(null);
  const { wear, ink } = useInk(line.confirmedAt, now);

  const held = draft !== null;
  useEffect(() => {
    onHold(row, held);
    return () => onHold(row, false);
  }, [onHold, row, held]);

  const save = async () => {
    // One at a time: what is typed while one is on its way goes after it.
    if (unsent.sending) return;
    let to = given;
    do {
      const typed = unsent.now.text;
      if (typed === null) return;
      const text = oneLine(typed);
      if (text === (to?.text ?? '')) return unsent.set(null);
      try {
        if (to && !text) {
          await unsent.during(onRemove(to));
          to = undefined;
        } else {
          const { line: id } = await unsent.during(to ? onChange('replace', to.id, text) : onChange('add', undefined, text));
          to = id ? { ...(to ?? line), id, text } : undefined;
        }
      } catch (e) {
        if (unsent.now.text !== null) unsent.set(unsent.now.text, whyNot(e));
        return;
      }
      if (unsent.now.text === typed) return unsent.set(null);
      if (to) unsent.move(`${place}.${to.id}`);
      // Leaving the line will save the rest.
    } while (!unsent.caret);
  };
  const leave = () => {
    unsent.writing(false);
    void save();
  };
  // Leaving the page is leaving the line.
  const gone = useEffectEvent(leave);
  useEffect(() => () => gone(), []);

  const full = (draft?.length ?? 0) >= longest;
  return (
    <li className="fact" data-menu={given ? row : undefined}>
      <TitleField
        ref={field}
        className="fact-text font-display"
        aria-label={`Line ${at + 1}`}
        aria-describedby={`${row}-said`}
        aria-invalid={failed === undefined ? undefined : true}
        value={draft ?? line.text}
        maxLength={longest}
        readOnly={isNew(line.id)}
        onChange={(e) => {
          if (draft === null) setFrom(line.text);
          unsent.set(e.target.value);
        }}
        onFocus={() => unsent.writing(true)}
        onBlur={leave}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composing(e)) onNext(e);
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          unsent.set(null);
          e.currentTarget.blur();
        }}
        {...ink}
      />
      <p className="fact-said" id={`${row}-said`} role={failed === undefined ? undefined : 'alert'}>
        {failed !== undefined ? (
          <>
            Not saved. {failed}
            <Button variant="link" onClick={() => void save()}>Try again</Button>
          </>
        ) : !given ? (
          'This line was removed while you were writing in it. Yours will be a new one.'
        ) : draft !== null && from !== line.text && oneLine(draft) !== line.text ? (
          `This line changed while you were writing in it, to “${line.text}”. Yours will take its place.`
        ) : full ? (
          `A line holds ${longest} characters, and this one is full.`
        ) : (
          <>
            {lineSaid(line, now)}
            {wear > 0 && `. ${uncheckedFor(line.confirmedAt, now)}.`}
          </>
        )}
      </p>
      {given && (
        <div className="fact-tools">
          <MenuMore of={row} label={`More for line ${at + 1}`} className="fact-more" />
          {wear > 0 && draft === null && (
            <Button
              variant="secondary"
              className="fact-true"
              onClick={(e) => {
                void onChange('confirm', line.id).catch(toastError);
                // The button goes, so a keyboard needs somewhere to be.
                if (!e.detail) field.current?.focus();
              }}
            >
              Still true
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

/**
 * The empty line at the end. Enter adds what is in it and leaves the caret there for the next, and a pasted list is a line each.
 * What the core refuses comes back into it, or waits under it while something else is being written there.
 */
export function NewFact({
  place,
  ids,
  longest,
  first,
  onAdd,
  ref,
}: {
  place: string;
  /** The lines there are. What was kept for another one, which has gone since, is offered here. */
  ids: readonly string[];
  longest: number;
  first?: boolean;
  onAdd: (text: string) => Promise<unknown>;
  ref?: Ref<HTMLTextAreaElement>;
}) {
  const [next] = useState(() => unsaved(`${place}+`));
  const [waiting] = useState(() => unsaved(`${place}+refused`));
  const { text, failed } = useUnsaved(next);
  const { text: refused, failed: why } = useUnsaved(waiting);
  const comeBack = (lines: string[], failed: string) => {
    if (!lines.length) return;
    // Not over anything typed since.
    const into = next.now.text === null || next.now.failed !== undefined ? next : waiting;
    into.set([...linesOf(into.now.text ?? ''), ...lines].join('\n'), failed);
  };
  const strays = useEffectEvent(() => comeBack(takeStrays(place, ids), ''));
  useEffect(() => strays(), []);

  // What is there at this moment: Escape empties the field and leaves it in one go.
  const add = async (said = next.now.text ?? '') => {
    const lines = [...linesOf(waiting.now.text ?? ''), ...linesOf(said)];
    if (!lines.length) return;
    next.set(null);
    waiting.set(null);
    const done = await next.during(waiting.during(Promise.allSettled(lines.map(onAdd))));
    const bad = done.find((r) => r.status === 'rejected');
    if (bad) comeBack(lines.filter((_, i) => done[i].status === 'rejected'), whyNot(bad.reason));
  };
  const lost = linesOf(refused ?? '');
  return (
    <li className="fact" data-new>
      <TitleField
        ref={ref}
        className="fact-text font-display"
        autoFocus={first}
        aria-label="A new line"
        placeholder="Write something they should know"
        value={text ?? ''}
        maxLength={longest}
        onChange={(e) => next.set(e.target.value || null)}
        onBlur={() => next.now.text && void add()}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData('text/plain');
          if (linesOf(pasted).length < 2) return;
          e.preventDefault();
          void add(`${next.now.text ?? ''}\n${pasted}`);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composing(e)) void add();
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          next.set(null);
          e.currentTarget.blur();
        }}
      />
      {(lost.length > 0 || failed !== undefined) && (
        <p className="fact-said" role="alert">
          {lost.length ? `${listed(lost.map((line) => `“${line}”`))} ${lost.length > 1 ? 'are' : 'is'} not saved. ${why}` : `Not saved. ${failed}`}
          <Button variant="link" onClick={() => void add()}>Try again</Button>
        </p>
      )}
    </li>
  );
}

/** A line of a teammate's page. */
export function FactRead({ text, confirmedAt, now }: { text: string; confirmedAt: number; now: number }) {
  const { wear, ink } = useInk(confirmedAt, now);
  return (
    <li className="fact">
      <p className="fact-text" {...ink}>
        {text}
      </p>
      <p className="fact-said">{wear > 0 ? `${uncheckedFor(confirmedAt, now)}.` : checkedSaid(confirmedAt, now)}</p>
    </li>
  );
}
