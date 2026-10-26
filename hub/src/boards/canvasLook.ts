import sansLatin from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url';
import sansLatinExt from '@fontsource-variable/geist/files/geist-latin-ext-wght-normal.woff2?url';
import monoLatin from '@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?url';
import monoLatinExt from '@fontsource-variable/geist-mono/files/geist-mono-latin-ext-wght-normal.woff2?url';

/* The board canvas is its own page in a frame, so it cannot use the app's fonts by
   name. These are the app's own files (the ones src/index.css loads), handed to the
   canvas so a board is set in the same type. Ranges as @fontsource-variable writes them. */
const LATIN =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';
const LATIN_EXT =
  'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF';

export type CanvasFont = { family: string; url: string; weight: string; unicodeRange: string; wait?: boolean };

/** `wait`: the canvas measures text with it, so it loads before the board opens. */
export const canvasFonts: CanvasFont[] = [
  { family: 'Geist Variable', url: sansLatin, weight: '100 900', unicodeRange: LATIN, wait: true },
  { family: 'Geist Variable', url: sansLatinExt, weight: '100 900', unicodeRange: LATIN_EXT },
  { family: 'Geist Mono Variable', url: monoLatin, weight: '100 900', unicodeRange: LATIN, wait: true },
  { family: 'Geist Mono Variable', url: monoLatinExt, weight: '100 900', unicodeRange: LATIN_EXT },
];
