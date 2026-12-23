import { createContext, use, type RefObject } from 'react';
import { turnInks, type Loop, type Turn } from '@/print';
import { LIVE, type Live } from './live';
import { inksOf, type Inks, type ThemeName } from './themes';

/** What every part of the page shares. */
type Home = {
  live: Live;
  theme: ThemeName;
  /** The prints' colours, turning together when the theme changes. */
  colours: Turn<Inks>;
  /** Null until the page is running. */
  loop: Loop | null;
  /** The page is moving by itself, so the bar should stay where it is. */
  gliding: RefObject<boolean>;
};

export const HomeContext = createContext<Home>({
  live: LIVE,
  theme: 'mixed',
  colours: turnInks(inksOf('mixed')),
  loop: null,
  gliding: { current: false },
});

export const useHome = () => use(HomeContext);

/** The narrow layout, the same width as in landing.css. */
export const isPhone = (width: number) => width <= 900;
