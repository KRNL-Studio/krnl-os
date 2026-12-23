import { memo, useRef, useState, type RefObject } from 'react';
import { useFrame } from '@/print/react';
import { Mark } from './icons';
import { useHome } from './home';
import { LINKS } from './links';

const NIGHT = { tone: 'night', solid: false, up: false };

/** The bar across the top. It takes the colour of whatever is under it, and moves out of the way on the way down. */
export const Bar = memo(function Bar({ main }: { main: RefObject<HTMLElement | null> }) {
  const { loop, gliding } = useHome();
  const [look, setLook] = useState(NIGHT);
  const last = useRef(0);
  useFrame(
    loop,
    main,
    ({ scroll, height, at }) => {
      const sections = [...main.current!.querySelectorAll<HTMLElement>(':scope > section')];
      const here = sections.filter((s) => at(s).top <= scroll + 40).pop();
      const inHero = here?.id === 'hero';
      const dive = scroll / Math.max(1, at(sections[0]).height - height);
      const tone = inHero
        ? dive > 0.8 && at(sections[0]).height > height * 1.5
          ? 'sheet'
          : 'night'
        : (here?.dataset.ground ?? 'night');
      let { up } = look;
      if (Math.abs(scroll - last.current) > 6) {
        up = scroll > last.current && scroll > height * 0.2 && !gliding.current;
        last.current = scroll;
      }
      const next = { tone, solid: !inHero, up };
      if (next.tone !== look.tone || next.solid !== look.solid || next.up !== look.up) setLook(next);
      return false;
    },
    { follow: true },
  );
  return (
    <header className="bar" data-tone={look.tone} data-solid={look.solid || undefined} data-up={look.up || undefined}>
      <a className="brand" href="#hero">
        <Mark />
        <span>KRNL OS</span>
      </a>
      <nav aria-label="Sections">
        <a href="#day">How it works</a>
        <a href="#inside">What’s inside</a>
        <a href="#teams">Teams</a>
        <a href="#pricing">Pricing</a>
        <a href={LINKS.docs}>Docs</a>
      </nav>
      <div className="enter">
        <a href={LINKS.signIn}>Sign in</a>
        <a className="btn line" href={LINKS.start}>
          Start free
        </a>
      </div>
    </header>
  );
});
