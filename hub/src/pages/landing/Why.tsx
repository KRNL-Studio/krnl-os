import { Fragment, memo, useRef } from 'react';
import { clamp, mix, part } from '@/print';
import { useFrame } from '@/print/react';
import { useHome } from './home';

const PROBLEM =
  'You use Claude for one thing, Codex for another and ChatGPT on your phone. None of them knows what the others did, so you explain everything again.';
const ANSWER = 'KRNL OS is the one place they all read from and write to.';
const WORDS = [...PROBLEM.split(' '), ...ANSWER.split(' ')];
const DIM = 0.17;

/** The words light up as you read. */
export const Why = memo(function Why() {
  const { loop } = useHome();
  const say = useRef<HTMLParagraphElement>(null);
  const words = useRef<HTMLElement[]>([]);
  const lit = useRef<number[]>([]);
  useFrame(
    loop,
    say,
    ({ scroll, height, at }) => {
      const place = at(say.current!);
      const reach = part(height * 0.86 - (place.top - scroll), 0, place.height + height * 0.28) * (WORDS.length + 6);
      if (!words.current.length) words.current = [...say.current!.querySelectorAll('span')];
      words.current.forEach((word, i) => {
        const light = mix(DIM, 1, clamp((reach - i) / 5));
        if (lit.current[i] === light) return;
        lit.current[i] = light;
        word.style.setProperty('--lit', `${light * 100}%`);
      });
      return false;
    },
    { follow: true },
  );
  return (
    <section id="why" className="why home-paper" data-ground="sheet">
      <div className="wrap">
        <p className="sr">
          {PROBLEM} {ANSWER}
        </p>
        <p ref={say} className="say" aria-hidden="true">
          {WORDS.map((word, i) => (
            <Fragment key={i}>
              <span>
                {i === WORDS.length - 1 ? (
                  <>
                    {word.slice(0, -1)}
                    <i>.</i>
                  </>
                ) : (
                  word
                )}
              </span>{' '}
            </Fragment>
          ))}
        </p>
      </div>
    </section>
  );
});
