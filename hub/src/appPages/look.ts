import { useMemo, useSyncExternalStore, type CSSProperties } from 'react';
import type { UiCover } from '@/components/intelligent-ui';
import { shapeText, type Drawing } from '@/components/intelligent-ui/draw/shape';
import { initial } from '@/print/app/initial';
import { activeWorld, subscribeTheme } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { tile } from '@/theme/world';

/* How an app is known wherever it is shown: the colour and the drawing of its cover. One from before covers has the first letter of
   its name, in its project's colour. */

export type AppLook = {
  /** Null in the colours of home: an app with no colour of its own that is in no project. */
  colour: string | null;
  drawing: Drawing;
  /** The drawing as the print takes it. */
  shape: string;
};

const COLOUR = /^#[0-9a-f]{6}$/i;

export function lookOf(title: string, cover?: Pick<UiCover, 'colour' | 'drawing'>, projectColour?: string): AppLook {
  const drawing = cover?.drawing ?? (initial(title) || 'mark');
  return { colour: cover?.colour && COLOUR.test(cover.colour) ? cover.colour : (projectColour ?? null), drawing, shape: shapeText(drawing) };
}

/** A look that is the same object until something in it changes. */
export function useLook(title: string, cover?: Pick<UiCover, 'colour' | 'drawing'>, projectColour?: string): AppLook {
  const drawing = cover?.drawing;
  const colour = cover?.colour;
  return useMemo(() => lookOf(title, { colour, drawing }, projectColour), [title, colour, drawing, projectColour]);
}

/** The ground of an app's picture and what is written on it, in the theme that is on. */
export function usePosterColours(colour: string | null): CSSProperties {
  const world = useSyncExternalStore(subscribeTheme, () => activeWorld(colour));
  const plain = usePrintLevel() === 'off';
  return useMemo(() => {
    const { surfaces, text, controls } = world.theme.values.frame;
    const flat = plain && tile(colour ?? world.print.hot, surfaces.bg);
    return { '--poster': flat ? flat.fill : surfaces.bg, '--poster-ink': flat ? flat.ink : text.fg, '--poster-stop': flat ? flat.ink : controls.focus } as CSSProperties;
  }, [world, plain, colour]);
}
