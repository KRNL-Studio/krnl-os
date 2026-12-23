import type { Theme } from './contract';

/* The parts of a person's look that belong to the screen in front of them, on top of the theme their account carries: which side
   the sidebar is on and whether it shows words, how big the text is and how round the corners are. They are kept on this device, like
   the layout, and are read before the first paint. */

export type Look = {
  side: 'left' | 'right';
  /** The sidebar keeps its words beside its icons, and the page moves over for them. */
  words: boolean;
  /** In pixels, where 16 is the theme as it was made. */
  text: number;
  /** The corner of a sheet in pixels, or null for the theme's own. */
  corners: number | null;
};

export const LOOK = 'atlas.look';
export const TEXT = { least: 14, own: 16, most: 20 } as const;
export const CORNERS = { least: 0, most: 28 } as const;
export const plainLook: Look = { side: 'left', words: false, text: TEXT.own, corners: null };

const within = (n: unknown, { least, most }: { least: number; most: number }): n is number =>
  typeof n === 'number' && Number.isInteger(n) && n >= least && n <= most;

export function readLook(): Look {
  try {
    const saved = JSON.parse(localStorage.getItem(LOOK) ?? '{}') as Partial<Look> | null;
    return {
      side: saved?.side === 'right' ? 'right' : 'left',
      words: saved?.words === true,
      text: within(saved?.text, TEXT) ? saved.text : TEXT.own,
      corners: within(saved?.corners, CORNERS) ? saved.corners : null,
    };
  } catch {
    return plainLook;
  }
}

export function saveLook(look: Look) {
  try {
    localStorage.setItem(LOOK, JSON.stringify(look));
  } catch {
    /* Keep it for this visit. */
  }
}

/** The theme at this person's text size and corners. */
export function withLook(theme: Theme, { text, corners }: Pick<Look, 'text' | 'corners'>): Theme {
  if (text === TEXT.own && corners === null) return theme;
  const { shape, type } = theme.values;
  const scale = text / TEXT.own;
  const size = (n: number) => Math.min(64, Math.max(8, Math.round(n * scale * 2) / 2));
  const { sans, mono, ...sizes } = type;
  return {
    ...theme,
    values: {
      ...theme.values,
      type: { sans, mono, ...(Object.fromEntries(Object.entries(sizes).map(([name, n]) => [name, size(n)])) as typeof sizes) },
      shape: corners === null ? shape : { small: Math.round(corners * 0.3), control: Math.round(corners * 0.65), card: Math.round(corners * 0.72), panel: corners },
    },
  };
}
