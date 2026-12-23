import { memo, useEffect, useRef, useState } from 'react';
import { approach, mix, wantsStill } from '@/print';
import { usePrint } from '@/print/react';
import { Choices } from './Choices';
import { isPhone, useHome } from './home';
import { Still } from './stills';
import { crowd, meaning, WITH, type With } from './crowd';

const CAN = [
  { value: 'view', label: 'View' },
  { value: 'comment', label: 'Comment' },
  { value: 'edit', label: 'Edit' },
] as const;

/** One print, then three over each other, then one ridge lent to somebody else. */
export const Teams = memo(function Teams() {
  const { live, loop, colours, theme } = useHome();
  const section = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const near = useRef({ team: 0, share: 0 });
  const [who, setWho] = useState<With>('me');
  const [can, setCan] = useState<(typeof CAN)[number]['value']>('view');
  const touched = useRef(false);

  const { wake } = usePrint(loop, host, 'people', (print, tick) => {
    const to = { team: who === 'team' ? 1 : 0, share: who === 'project' ? 1 : 0 };
    const k = approach(tick.dt, 260);
    const { team, share } = near.current;
    const next = { team: mix(team, to.team, k), share: mix(share, to.share, k) };
    const settled = Math.abs(next.team - to.team) + Math.abs(next.share - to.share) < 0.0005;
    near.current = settled ? to : next;
    const { inks, turning } = colours.at(tick.now);
    print.draw({
      ...inks,
      ...crowd(print.width, print.height, near.current.team, near.current.share, isPhone(tick.width)),
    });
    return turning || !settled;
  });
  useEffect(wake, [wake, theme, who]);

  // It shows the team by itself, once, unless someone has already chosen.
  useEffect(() => {
    if (wantsStill()) return;
    let timer = 0;
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        seen.disconnect();
        timer = window.setTimeout(() => {
          if (!touched.current) setWho('team');
        }, 1500);
      },
      { threshold: 0.6 },
    );
    seen.observe(section.current!);
    return () => {
      seen.disconnect();
      clearTimeout(timer);
    };
  }, []);

  const words = meaning(live);
  return (
    <section id="teams" ref={section} className="teams home-paper" data-ground="sheet">
      <div ref={host} className="print" aria-hidden="true">
        {WITH.map(({ value }) => (
          <Still key={value} of={value} off={value !== who} />
        ))}
      </div>
      <div className="wrap">
        <div className="words">
          <h2>
            Start alone<i>.</i>
            <br />
            Add people later<i>.</i>
          </h2>
          <Choices
            label="Who is in it"
            className="seg big"
            choices={WITH}
            value={who}
            onPick={(next) => {
              touched.current = true;
              setWho(next);
            }}
          />
          <div className="with">
            {WITH.map(({ value }) => (
              <div key={value} data-on={value === who || undefined}>
                <p>{words[value]}</p>
                {value === 'project' && live.projectSharing && (
                  <Choices label="What they can do" choices={CAN} value={can} onPick={setCan} />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
});
