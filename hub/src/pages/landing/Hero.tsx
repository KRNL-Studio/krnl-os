import { memo, useEffect, useRef, useState } from 'react';
import { clamp, ease, hero, mix } from '@/print';
import { usePrint } from '@/print/react';
import { DIVE, heroMotion } from './heroMotion';
import { useHome } from './home';
import { LINKS } from './links';
import { Still } from './stills';
import { trialLine } from './words';

/* What runs into the print, and the end of the ridge each name sits beside, in the mark's own units. */
const ENDS = [
  { name: 'Claude', x: 6, y: 111, side: 'left' },
  { name: 'Codex', x: 8, y: 137, side: 'left' },
  { name: 'ChatGPT', x: 28, y: 178, side: 'left' },
  { name: 'Your docs', x: 154, y: 42, side: 'right' },
  { name: 'Your team', x: 189, y: 118, side: 'right' },
  { name: 'Your code', x: 186, y: 142, side: 'right' },
] as const;

export const Hero = memo(function Hero() {
  const { live, loop, colours, theme, gliding } = useHome();
  const section = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const hold = useRef<HTMLButtonElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const ends = useRef<HTMLDivElement>(null);
  const tag = useRef<HTMLDivElement>(null);
  const ring = useRef<SVGCircleElement>(null);
  const [motion] = useState(heroMotion);
  const [arrived, setArrived] = useState(false);
  // With a still picture there is nothing to dive into, so the hero is one screen tall.
  const [short, setShort] = useState(false);
  const seen = useRef({ dive: -1, tag: 0, width: 0 });
  const glide = useRef<{ from: number; to: number; began: number } | null>(null);

  const { state, wake } = usePrint(
    loop,
    host,
    'mark',
    (print, tick) => {
      const still = print.state === 'still';
      const place = tick.at(section.current!);
      const length = place.height - tick.height;
      let { scroll } = tick;
      if (glide.current) {
        const { from, to, began } = glide.current;
        const t = clamp((tick.now - began) / DIVE);
        scroll = mix(from, to, ease(t));
        window.scrollTo({ top: scroll, behavior: 'instant' });
        if (t === 1) glide.current = null;
      }
      gliding.current = glide.current !== null;
      if (scroll === 0 && short !== still) setShort(still);
      const dive = length > 8 ? clamp(scroll / length) : 0;
      if (seen.current.width !== tick.width)
        seen.current = { dive: -1, tag: tag.current!.offsetWidth, width: tick.width };

      const now = motion.step({
        width: print.width,
        height: print.height,
        now: tick.now,
        dt: tick.dt,
        time: tick.time,
        dive,
        whole: still || print.state === 'held',
        tag: seen.current.tag,
      });
      const { inks, turning } = colours.at(tick.now);
      if (print.draw(hero(inks, now.pose))) motion.begin(tick.now);

      if (dive !== seen.current.dive) {
        seen.current.dive = dive;
        const visibility = now.words ? '' : 'hidden';
        Object.assign(words.current!.style, {
          opacity: now.words,
          transform: `translateY(${-dive * 160}px)`,
          visibility,
        });
        Object.assign(hold.current!.style, { visibility, pointerEvents: dive > 0.05 ? 'none' : '' });
        ends.current!.style.opacity = String(now.words);
      }
      Object.assign(tag.current!.style, {
        transform: `translate(${now.tag.x}px,${now.tag.y}px) scale(${now.tag.scale})`,
        opacity: now.words * now.tag.opacity,
      });
      // It is only there while it fills: a dashed ring is something the browser has to learn to draw.
      Object.assign(ring.current!.style, {
        strokeDashoffset: 1 - now.press,
        visibility: now.press > 0 ? 'visible' : 'hidden',
      });
      if (now.arrived !== arrived) setArrived(now.arrived);

      if (now.open) {
        navigator.vibrate?.(18);
        // Past the last of the dive, which is a plain sheet: whoever held on lands on the words that follow it.
        const end = place.top + place.height + 2;
        if (still) window.scrollTo({ top: end, behavior: 'instant' });
        else glide.current = { from: scroll, to: end, began: tick.now };
      }
      if (now.moving || turning || glide.current) return true;
      return print.state === 'live' ? 'drift' : false;
    },
    { follow: true },
  );
  useEffect(wake, [wake, theme]);

  // Anyone who scrolls while the page is diving takes over.
  useEffect(() => {
    const take = () => {
      glide.current = null;
    };
    window.addEventListener('wheel', take, { passive: true });
    window.addEventListener('touchmove', take, { passive: true });
    window.addEventListener('keydown', take);
    return () => {
      window.removeEventListener('wheel', take);
      window.removeEventListener('touchmove', take);
      window.removeEventListener('keydown', take);
    };
  }, []);

  return (
    <section id="hero" ref={section} className="hero" data-short={short || undefined}>
      <div className="pin">
        <div ref={host} className="print" aria-hidden="true">
          <Still of="hero" />
        </div>
        <div ref={ends} className="ends" data-in={arrived || undefined} aria-hidden="true">
          {ENDS.map(({ name, x, y, side }) => (
            <span key={name} data-side={side} style={{ '--x': x - 97, '--y': y - 112 } as React.CSSProperties}>
              <b>{name}</b>
            </span>
          ))}
        </div>
        <button
          ref={hold}
          type="button"
          className="hold"
          aria-label="Press and hold the fingerprint to open KRNL OS"
          data-state={state}
          onPointerDown={(e) => {
            if (e.button) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            motion.move(e.clientX, e.clientY, e.pointerType === 'mouse');
            motion.hold();
            wake();
          }}
          onPointerMove={(e) => {
            motion.move(e.clientX, e.clientY, e.pointerType === 'mouse');
            wake();
          }}
          onLostPointerCapture={() => {
            motion.letGo();
            wake();
          }}
          onPointerLeave={() => {
            motion.leave();
            wake();
          }}
          onClick={(e) => {
            motion.click(e.detail === 0);
            wake();
          }}
          onContextMenu={(e) => e.preventDefault()}
        />
        <div ref={tag} className="tag" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="9" />
            <circle ref={ring} className="go" cx="12" cy="12" r="9" pathLength="1" />
          </svg>
          Press and hold
        </div>
        <div ref={words} className="pitch">
          <h1>
            The centre of <br />
            all your work<i>.</i>
          </h1>
          <div className="under">
            <p>
              Your AIs, your team and your data all come back to KRNL OS.{' '}
              {live.sharedMemory
                ? 'Tell Claude something today, and Codex and ChatGPT know it tomorrow.'
                : 'What Claude writes down today, Codex and ChatGPT can read tomorrow.'}
            </p>
            <div className="acts">
              <a className="btn" href={LINKS.start}>
                Start free
              </a>
              <a className="btn line" href="#day">
                See how it works
              </a>
              <small>{trialLine(live)}</small>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
});
