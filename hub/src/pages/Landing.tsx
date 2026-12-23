import { useEffect, useMemo, useRef, useState } from 'react';
import { turnInks } from '@/print';
import { useLoop } from '@/print/react';
import { Bar } from './landing/Bar';
import { Control } from './landing/Control';
import { Day } from './landing/Day';
import { End } from './landing/End';
import { Hero } from './landing/Hero';
import { HomeContext } from './landing/home';
import { MarkPaths } from './landing/icons';
import { Inside, type Density } from './landing/Inside';
import { LIVE, type Live } from './landing/live';
import { Memory } from './landing/Memory';
import { Pricing } from './landing/Pricing';
import { Teams } from './landing/Teams';
import { Tints } from './landing/stills';
import { inksOf, panelInksOf, THEMES, type ThemeName } from './landing/themes';
import { Why } from './landing/Why';
import './landing/landing.css';

/** The browser's own edges follow the page: the overscroll and the bar round the address. Put back on the way out. */
function usePageColour(theme: ThemeName) {
  useEffect(() => {
    const { style } = document.documentElement;
    const metas = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
    const before = { background: style.background, colours: metas.map((meta) => meta.content) };
    const { night } = THEMES[theme];
    style.background = night;
    for (const meta of metas) meta.content = night;
    return () => {
      style.background = before.background;
      metas.forEach((meta, i) => {
        meta.content = before.colours[i];
      });
    };
  }, [theme]);
}

/** What a signed-out visitor sees at the site's root. */
export function Landing({ live = LIVE }: { live?: Live }) {
  const main = useRef<HTMLElement>(null);
  const gliding = useRef(false);
  const loop = useLoop();
  const [theme, setTheme] = useState<ThemeName>('mixed');
  const [density, setDensity] = useState<Density>('regular');
  const [colours] = useState(() => turnInks(inksOf('mixed')));
  usePageColour(theme);
  const [turn] = useState(() => (name: ThemeName) => {
    colours.to(inksOf(name), performance.now());
    setTheme(name);
  });
  const home = useMemo(() => ({ live, theme, colours, loop, gliding }), [live, theme, colours, loop]);
  return (
    <HomeContext value={home}>
      <div className="landing" data-theme={theme} data-density={density}>
        <MarkPaths />
        <Tints inks={inksOf(theme)} panel={panelInksOf(theme)} />
        <Bar main={main} />
        <main ref={main}>
          <Hero />
          <Why />
          <Day />
          <Inside density={density} onTheme={turn} onDensity={setDensity} />
          {live.sharedMemory && <Memory />}
          {live.aiPermissions && <Control />}
          <Teams />
          <Pricing />
          <End />
        </main>
      </div>
    </HomeContext>
  );
}
