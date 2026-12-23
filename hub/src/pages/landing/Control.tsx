import { memo, useEffect, useRef, useState } from 'react';
import { rest, wantsStill } from '@/print';
import { usePrint } from '@/print/react';
import { Choices } from './Choices';
import { useHome } from './home';
import { Icon } from './icons';
import { AIS, arrival, DELETING, LEVELS, outcome, RULES, type Ai, type Level, type Step } from './rules';
import { Still } from './stills';

const AI_CHOICES = AIS.map((value) => ({ value, label: value }));

type Try = { ai: Ai; rule: number; step: Step; run: number };

/** What each AI may do, and one of them trying it. Shown when that can be set in the product. */
export const Control = memo(function Control() {
  const { loop, colours, theme } = useHome();
  const scene = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [ai, setAi] = useState<Ai>('Codex');
  const [levels, setLevels] = useState(() => {
    const start = RULES.map((rule) => rule.start);
    return { Claude: start, Codex: start, ChatGPT: start };
  });
  const [now, setNow] = useState<Try | null>(null);

  const { wake } = usePrint(loop, host, 'mark', (print, tick) => {
    const { inks, turning } = colours.at(tick.now);
    const { width, height } = print;
    print.draw(
      rest(inks, {
        width,
        height,
        time: 4,
        at: [0.525, 0.44],
        focus: [92, 98],
        zoom: Math.max(width / 152, height / 126),
        cell: 11,
        spread: Math.max(640, width),
        heat: 0.92,
      }),
    );
    return turning;
  });
  useEffect(wake, [wake, theme]);

  const attempt = (who: Ai, rule: number) =>
    setNow((before) => ({ ai: who, rule, step: 'coming', run: (before?.run ?? 0) + 1 }));
  const set = (rule: number, level: Level) =>
    setLevels((all) => ({ ...all, [ai]: all[ai].map((l, i) => (i === rule ? level : l)) }));

  // The first try starts when the demo is properly on the screen.
  useEffect(() => {
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        seen.disconnect();
        setNow((before) => before ?? { ai: 'Codex', rule: DELETING, step: 'coming', run: 1 });
      },
      { threshold: 0.45 },
    );
    seen.observe(scene.current!);
    return () => seen.disconnect();
  }, []);

  // It comes in, reaches for the thing, and then the rule decides.
  const { run, step } = now ?? {};
  const level = now && levels[now.ai][now.rule];
  useEffect(() => {
    if (!step || !level || (step !== 'coming' && step !== 'reaching')) return;
    const quick = wantsStill();
    const timer = setTimeout(
      () => setNow((t) => t && { ...t, step: step === 'coming' ? 'reaching' : arrival(level) }),
      quick ? 0 : step === 'coming' ? 500 : 950,
    );
    return () => clearTimeout(timer);
  }, [run, step, level]);

  const decide = (next: 'once' | 'always' | 'refused') => {
    if (!now) return;
    if (next === 'always')
      setLevels((all) => ({ ...all, [now.ai]: all[now.ai].map((l, i) => (i === now.rule ? 'allow' : l)) }));
    setNow({ ...now, step: next });
  };

  const shown = now ?? { ai, rule: DELETING, step: 'coming' as const, run: 0 };
  const rule = RULES[shown.rule];
  const said = outcome(shown.ai, rule, shown.step);
  // The card keeps its last words while it leaves.
  const [last, setLast] = useState(said);
  if (said && (said.text !== last?.text || said.small !== last.small)) setLast(said);
  const done = shown.step === 'allowed' || shown.step === 'once' || shown.step === 'always';
  const refused = shown.step === 'blocked' || shown.step === 'refused';

  return (
    <section id="control" className="control">
      <div className="wrap">
        <div className="spread">
          <h2>
            You decide what
            <br />
            each AI can do<i>.</i>
          </h2>
          <p>
            They can do a lot out of the box. Turn anything down to “Ask me”, or off, for each AI on its own. Try it.
          </p>
        </div>
        <div className="guard">
          <div className="who">
            <Choices
              label="Your AIs"
              className="tabs"
              choices={AI_CHOICES}
              value={ai}
              onPick={(name) => {
                setAi(name);
                attempt(name, DELETING);
              }}
            />
            <ul aria-label={`What ${ai} can do`}>
              {RULES.map(({ name }, i) => (
                <li key={name}>
                  <span>{name}</span>
                  <Choices
                    label={name}
                    choices={LEVELS}
                    value={levels[ai][i]}
                    onPick={(next) => {
                      set(i, next);
                      attempt(ai, i);
                    }}
                  />
                </li>
              ))}
            </ul>
          </div>
          <div ref={scene} className="scene">
            <div ref={host} className="print" aria-hidden="true">
              <Still of="scene" />
            </div>
            <div
              key={shown.run}
              className="file"
              data-gone={(done && rule.did === 'deleted') || undefined}
              data-no={refused || undefined}
            >
              <Icon name="docs" />
              <b>{rule.thing}</b>
              <span>{rule.kind}</span>
            </div>
            <div className="ptr" data-at={shown.step === 'coming' ? 'side' : 'file'} aria-hidden="true">
              <svg viewBox="0 0 28 36">
                <path d="M3 2v28l7.2-7 5.4 11 5.4-2.5-5-10.8H26z" strokeLinejoin="round" strokeWidth="2" />
              </svg>
              <em>{shown.ai}</em>
            </div>
            <div className="ask" data-off={!said || undefined} aria-live="polite">
              {last && (
                <>
                  <small>{last.small}</small>
                  <b>{last.text}</b>
                </>
              )}
              {shown.step === 'asking' && (
                <div className="picks">
                  <button type="button" onClick={() => decide('once')}>
                    Allow once
                  </button>
                  <button type="button" onClick={() => decide('always')}>
                    Always
                  </button>
                  <button type="button" onClick={() => decide('refused')}>
                    No
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
});
