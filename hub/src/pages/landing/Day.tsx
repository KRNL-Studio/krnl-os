import { memo, useEffect, useRef, useState } from 'react';
import { clamp, wantsStill } from '@/print';
import { usePrint } from '@/print/react';
import {
  advance,
  CAPTIONS,
  clockAt,
  CUTS,
  cutAt,
  FIRST,
  flightAt,
  flightPath,
  hasLeft,
  LATE,
  latest,
  lettersAt,
  PLACES,
  SLOTS,
  STILL_AT,
  sunAt,
  TALKS,
  timeAt,
  TYPED,
  type Clock,
} from './timeline';
import { isPhone, useHome } from './home';
import { Icon, Mark } from './icons';
import { Still } from './stills';

/** How often the clock, the sun's handle, the line under the stage and the typed words are written while the day plays, in ms. */
const WRITE_EVERY = 30;

/** What has to be measured on the stage, once for each size it has. */
type Measured = {
  size: string;
  /** For each slot, how far away its conversation is. */
  flights: { dx: number; dy: number }[];
  /** For each typed line, how much of its bubble shows after so many letters: how far in from the right and from the bottom. */
  bubbles: { element: HTMLElement; steps: { right: number; bottom: number }[] }[];
};

/** Offsets inside the stage, without the tilt of the windows. */
function within(stage: HTMLElement, el: HTMLElement) {
  let x = 0;
  let y = 0;
  for (let at: HTMLElement | null = el; at && at !== stage; at = at.offsetParent as HTMLElement | null) {
    x += at.offsetLeft;
    y += at.offsetTop;
  }
  return { x, y };
}

/** Change the words in place. `textContent` would put a new node in, and the browser then looks at the whole page's styles again. */
function write(element: Element, words: string) {
  (element.firstChild as Text).data = words;
}

/** A bubble is laid out with all its words from the start, so nothing around it moves. This is where each letter ends. */
function measureBubble(bubble: HTMLElement): { right: number; bottom: number }[] {
  const [shown, rest] = bubble.children;
  const text = `${shown.textContent}${rest.textContent}`;
  const node = document.createTextNode(text);
  shown.replaceChildren(node);
  rest.replaceChildren(document.createTextNode(''));
  const range = document.createRange();
  const full = { width: bubble.offsetWidth, height: bubble.offsetHeight };
  range.selectNodeContents(node);
  // The window is tilted, so distances are taken along the text from its first letter to its last.
  const lines = [...range.getClientRects()];
  const style = getComputedStyle(bubble);
  const left = parseFloat(style.paddingLeft);
  const pad = parseFloat(style.paddingRight);
  const lineHeight = parseFloat(style.lineHeight);
  const steps = [{ right: Math.max(0, full.width - left - pad), bottom: Math.max(0, (lines.length - 1) * lineHeight) }];
  let widest = 0;
  for (let n = 1; n <= text.length; n++) {
    range.setStart(node, 0);
    range.setEnd(node, n);
    const rects = range.getClientRects();
    const last = rects[rects.length - 1];
    widest = Math.max(widest, last.width);
    steps.push({
      right: Math.max(0, full.width - left - pad - widest),
      bottom: Math.max(0, (lines.length - rects.length) * lineHeight),
    });
  }
  return steps;
}

export const Day = memo(function Day() {
  const { loop, colours, theme } = useHome();
  const stage = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const time = useRef<HTMLTimeElement>(null);
  const sun = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLSpanElement>(null);
  const slots = useRef<HTMLUListElement>(null);
  const clock = useRef<Clock>({ t: STILL_AT, playing: false, rested: 0 });
  const drag = useRef<DOMRect | null>(null);
  const measured = useRef<Measured>({ size: '', flights: [], bubbles: [] });
  const shown = useRef({ at: 0, minute: '', letters: [] as number[], flights: [] as number[] });
  const [playing, setPlaying] = useState(false);
  // Which of the day's moments has passed. Everything that only appears or changes is drawn from this one.
  const [cut, setCut] = useState(() => cutAt(STILL_AT));
  const t = CUTS[cut];

  const measure = (size: string) => {
    if (measured.current.size === size) return measured.current;
    const s = stage.current!;
    const talks = [...s.querySelectorAll<HTMLElement>('.home-talk')];
    const flights = [...slots.current!.children].map((li, i) => {
      const talk = talks[SLOTS[i].talk];
      const from = within(s, talk);
      const to = within(s, li as HTMLElement);
      return { dx: from.x + 20 - to.x, dy: from.y + talk.offsetHeight - 70 - to.y };
    });
    const bubbles = [...s.querySelectorAll<HTMLElement>('.me')].map((element) => ({
      element,
      steps: measureBubble(element),
    }));
    shown.current = { at: 0, minute: '', letters: [], flights: [] };
    return (measured.current = { size, flights, bubbles });
  };

  const { state, wake } = usePrint(loop, host, 'day', (print, tick) => {
    clock.current = advance(clock.current, tick.dt, tick.idle);
    const day = clock.current.t;
    const { width, height } = print;
    if (!width) return false;
    const phone = isPhone(tick.width);
    const { flights, bubbles } = measure(`${width}x${height}`);
    const [x, y] = sunAt(day, phone);
    const { inks, turning } = colours.at(tick.now);
    print.draw({ ...inks, time: tick.time, day, sun: [x, y], cell: phone ? 5 : 6 });

    // By itself the day moves these by less than two pixels at a time, so thirty times a second is as smooth, at half the work.
    if (!clock.current.playing || tick.now - shown.current.at >= WRITE_EVERY) {
      shown.current.at = tick.now;
      sun.current!.style.transform = `translate(${x * width}px,${y * height}px)`;
      track.current!.style.transform = `scaleX(${day})`;
      const minute = clockAt(day);
      if (shown.current.minute !== minute) {
        shown.current.minute = minute;
        write(time.current!, minute);
        // While it plays, a screen reader hears each part of the day once and not every minute.
        if (!clock.current.playing) {
          sun.current!.setAttribute('aria-valuenow', String(Math.round(day * 100)));
          sun.current!.setAttribute('aria-valuetext', `${minute}. ${latest(CAPTIONS, day).text}`);
        }
      }
      TYPED.forEach(({ text, from, to }, i) => {
        const letters = lettersAt(text.length, from, to, day);
        if (shown.current.letters[i] === letters) return;
        shown.current.letters[i] = letters;
        const { element, steps } = bubbles[i];
        const [typed, rest] = element.children;
        write(typed, text.slice(0, letters));
        write(rest, text.slice(letters));
        element.style.setProperty('--bubble-right', `${steps[letters].right}px`);
        element.style.setProperty('--bubble-bottom', `${steps[letters].bottom}px`);
      });
    }
    SLOTS.forEach(({ lands }, i) => {
      const e = flightAt(lands, day);
      if (shown.current.flights[i] === e) return;
      shown.current.flights[i] = e;
      (slots.current!.children[i] as HTMLElement).style.transform =
        e > 0 && e < 1 ? flightPath(e, flights[i].dx, flights[i].dy) : '';
    });
    const next = cutAt(day);
    if (next !== cut) setCut(next);
    if (turning) return true;
    if (clock.current.playing && !(day === 1 && tick.idle)) return true;
    return print.state === 'live' ? 'drift' : false;
  });
  useEffect(wake, [wake, theme]);

  const play = (on: boolean) => {
    const { t: now } = clock.current;
    clock.current = { t: on && now >= 1 ? 0 : now, playing: on, rested: 0 };
    shown.current.minute = '';
    setPlaying(on);
    wake();
  };
  const go = (to: number) => {
    if (clock.current.playing) play(false);
    clock.current = { ...clock.current, t: clamp(to) };
    wake();
  };
  // The page is drawn for someone who does not get the animation. Everyone else starts the day at the beginning.
  useEffect(() => {
    if (!loop || wantsStill()) return;
    clock.current = { t: FIRST, playing: true, rested: 0 };
    setPlaying(true);
    setCut(cutAt(FIRST));
  }, [loop]);

  const landed = SLOTS.filter(({ lands }) => t >= lands).length;
  return (
    <section id="day" className="hours">
      <div className="wrap">
        <div className="spread">
          <h2>
            One day. Three AIs<i>.</i>
            <br />
            Nothing repeated<i>.</i>
          </h2>
          <p>
            Connect each AI once. It reads your projects before it starts and writes back what it did. Drag the sun to
            move through the day.
          </p>
        </div>
        <ol className="sr">
          {CAPTIONS.map(({ text }) => (
            <li key={text}>{text}</li>
          ))}
        </ol>
        <div
          ref={stage}
          className="stage"
          data-late={t >= LATE || undefined}
          data-still={state === 'still' || state === 'held' || undefined}
        >
          <div ref={host} className="print" aria-hidden="true">
            {(['morning', 'afternoon', 'evening'] as const).map((of, i) => (
              <Still key={of} of={of} off={latest(PLACES, t) !== PLACES[i]} />
            ))}
          </div>
          <div className="clock" aria-hidden="true">
            <time ref={time}>{clockAt(STILL_AT)}</time>
            <span>{latest(PLACES, t).text}</span>
          </div>
          <div
            ref={sun}
            className="sun"
            role="slider"
            tabIndex={0}
            aria-label="Time of day"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={STILL_AT * 100}
            aria-valuetext={`${clockAt(STILL_AT)}. ${latest(CAPTIONS, STILL_AT).text}`}
            onPointerDown={(e) => {
              if (e.button) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              drag.current = stage.current!.getBoundingClientRect();
              play(false);
            }}
            onPointerMove={(e) => {
              if (drag.current)
                go(timeAt((e.clientX - drag.current.left) / drag.current.width, isPhone(window.innerWidth)));
            }}
            onLostPointerCapture={() => {
              drag.current = null;
            }}
            onKeyDown={(e) => {
              const step = {
                ArrowRight: 0.02,
                ArrowUp: 0.02,
                ArrowLeft: -0.02,
                ArrowDown: -0.02,
                PageUp: 0.1,
                PageDown: -0.1,
                Home: -1,
                End: 1,
              }[e.key];
              if (!step) return;
              e.preventDefault();
              go(clock.current.t + step);
            }}
          />
          {TALKS.map((talk, i) => {
            const until = TALKS[i + 1]?.from ?? 2;
            return (
              <div
                key={talk.ai}
                className="ai"
                data-look={talk.look}
                data-at={t < talk.from ? 'before' : t < until ? 'on' : 'after'}
                aria-hidden="true"
              >
                <div className="wbar">
                  <i />
                  {talk.ai}
                  <span>{talk.on}</span>
                </div>
                <div className="home-talk">
                  {talk.lines.map(({ text, from, typed, tool, saved }) =>
                    typed === undefined ? (
                      <p key={text} className={saved ? 'saved' : undefined} data-off={t < from || undefined}>
                        {saved && <Icon name="check" />}
                        {tool && <em>{tool}</em>}
                        {text}
                      </p>
                    ) : (
                      <p key={text} className="me" data-off={t < from || undefined}>
                        <span>{text}</span>
                        <span />
                      </p>
                    ),
                  )}
                </div>
              </div>
            );
          })}
          <div className="os" aria-hidden="true">
            <div className="osbar">
              <Mark />
              <b>KRNL OS</b>
              <span>ClipBubble</span>
              <em>{landed} new</em>
            </div>
            <div className="ospage">
              <h3>
                Retina exports<i>.</i>
              </h3>
              <p className="none" data-off={landed > 0 || undefined}>
                Nothing here yet. It fills as you work.
              </p>
              <ul ref={slots}>
                {SLOTS.map(({ icon, title, lands, says }) => {
                  const now = latest(says, t);
                  return (
                    <li key={title} data-at={!hasLeft(lands, t) ? 'before' : t < lands ? 'flying' : 'in'}>
                      {icon === 'mark' ? <Mark /> : <Icon name={icon} />}
                      <b>{title}</b>
                      <span className="says">
                        {says.map((say) => (
                          <span key={say.label} data-look={say.look} data-on={say === now || undefined}>
                            {say.label}
                          </span>
                        ))}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        </div>
        <div className="player">
          <button type="button" onClick={() => play(!playing)} aria-label={playing ? 'Pause the day' : 'Play the day'}>
            <Icon name={playing ? 'pause' : 'play'} />
          </button>
          <p>{latest(CAPTIONS, t).text}</p>
          <div className="track" aria-hidden="true">
            <span ref={track} style={{ transform: `scaleX(${STILL_AT})` }} />
          </div>
          <small>Sample project. The windows are drawn for this page.</small>
        </div>
      </div>
    </section>
  );
});
