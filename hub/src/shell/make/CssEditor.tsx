import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import type { Theme } from '@/theme/contract';
import { distil, type Note } from '@/theme/made/css';
import { PLACES, VARIABLES } from '@/theme/made/names';
import { LIMITS } from '@/theme/made/own';
import { variables } from '@/theme/variables';
import type { Change } from './useMaker';

/** Someone's own CSS, with the names it can use beside it. What is wrong is marked on its line, and said under it. */
export function CssEditor({ css, theme, change }: { css: string; theme: Theme; change: Change }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const gutter = useRef<HTMLDivElement>(null);
  const [line, setLine] = useState<number>();
  const { notes, rules } = useMemo(() => distil(css), [css]);
  const vars = useMemo(() => variables(theme), [theme]);
  const set = (next: string) => change(({ extra }) => ({ extra: { ...extra, css: next.trim() ? next : undefined, rules: undefined } }), 'css');
  const lines = css.split('\n').length;
  const at = new Map<number, Note['kind']>();
  for (const note of notes) if (at.get(note.line) !== 'wrong') at.set(note.line, note.kind);

  const insert = (text: string) => {
    const el = field.current;
    if (!el) return;
    const [from, to] = [el.selectionStart, el.selectionEnd];
    set(css.slice(0, from) + text + css.slice(to));
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(from + text.length, from + text.length);
    });
  };
  const go = (n: number) => {
    const el = field.current;
    if (!el) return;
    const from = css.split('\n').slice(0, n - 1).reduce((sum, l) => sum + l.length + 1, 0);
    el.focus();
    el.setSelectionRange(from, from + (css.split('\n')[n - 1]?.length ?? 0));
    setLine(n);
  };
  const off = !!css.trim() && !!document.querySelector('[data-guard]');
  const wrong = notes.filter((note) => note.kind !== 'stays');
  const stays = notes.filter((note) => note.kind === 'stays');
  return (
    <div className="make-css">
      <div>
        <div className="make-code" data-field-frame>
          <div ref={gutter} aria-hidden>
            {Array.from({ length: lines }, (_, i) => (
              <i key={i} data-kind={at.get(i + 1)} data-at={line === i + 1 || undefined}>
                {i + 1}
              </i>
            ))}
          </div>
          <Textarea
            ref={field}
            variant="bare"
            aria-label="Your CSS"
            aria-invalid={wrong.some((n) => n.kind === 'wrong') || undefined}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap="off"
            rows={14}
            maxLength={LIMITS.css}
            placeholder={'h1 {\n  letter-spacing: 0;\n}'}
            value={css}
            onChange={(e) => {
              setLine(undefined);
              set(e.target.value);
            }}
            onScroll={(e) => gutter.current?.style.setProperty('translate', `0 ${-e.currentTarget.scrollTop}px`)}
          />
        </div>
        <div aria-live="polite">{wrong.length > 0 && <Notes of={wrong} go={go} />}</div>
        {off && <p>It is off on this page. Open another one to see it.</p>}
        <p>
          It works for you, everywhere but where KRNL OS asks you something that matters, such as signing in, permissions or deleting.{' '}
          {css.trim() && (rules.length ? `If you give the theme away, ${rules.length === 1 ? 'one rule goes' : `${rules.length} rules go`} with it.` : 'None of it goes with the theme if you give it away.')}
        </p>
        {stays.length > 0 && (
          <details>
            <summary>What stays with you</summary>
            <Notes of={stays} go={go} />
          </details>
        )}
      </div>
      <div className="make-vars" role="group" aria-label="Names you can use">
        <section>
          <h3>Places</h3>
          {PLACES.map((name) => (
            <Button key={name} variant="ghost" size="xs" onClick={() => insert(`${name} {\n  \n}\n`)}>
              {name}
            </Button>
          ))}
        </section>
        {VARIABLES.map((group) => (
          <section key={group.name}>
            <h3>{group.name}</h3>
            {group.vars.map((name) => (
              <Button key={name} variant="ghost" size="xs" onClick={() => insert(`var(${name})`)}>
                {/^(#|rgb)/.test(vars[name] ?? '') && <i style={{ '--swatch': vars[name] } as CSSProperties} aria-hidden />}
                {name}
              </Button>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

const Notes = ({ of, go }: { of: Note[]; go: (line: number) => void }) => (
  <ul className="make-notes">
    {of.slice(0, 40).map((note, i) => (
      <li key={i} data-kind={note.kind}>
        <Button variant="ghost" size="xs" aria-label={`Go to line ${note.line}`} onClick={() => go(note.line)}>
          {note.line}
        </Button>
        <span>{note.text}</span>
      </li>
    ))}
  </ul>
);
