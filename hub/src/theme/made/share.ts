import { depth } from '../builtins';
import { readTheme, type Theme } from '../contract';
import { workDensity } from '../density';
import { isDark } from '../world';
import { distil } from './css';
import { newId, settle } from './make';
import { isOwn, known } from './own';
import { bare, MOST } from './photo';

/* A theme on its way to someone else, and one that comes from someone else. */

/** The theme without its maker's own CSS. The part of it that can travel goes along as plain rules. */
export function shareable(theme: Theme): Theme {
  if (!theme.own?.css) return theme;
  const { css, rules: _, ...own } = theme.own;
  const { rules } = distil(css);
  return { ...theme, own: { ...own, ...(rules.length && { rules }) } };
}

/** What someone else made, made good: words that can be read, and sizes and shadows of the app's own kind. Null when it is no theme, or
 *  has anything in it that may not travel. */
export function fromElsewhere(value: unknown): Theme | null {
  const theme = readTheme(value);
  const own = theme?.own && known(theme.own);
  if (!theme || own?.css !== undefined || (own && !isOwn(own))) return null;
  const frame = settle(theme.values.frame, 4.75).surface;
  const page = settle(theme.values.page, 4.5).surface;
  const { type } = theme.values;
  const usual = Object.entries(workDensity.type).every(([name, size]) => {
    const px = type[name as keyof typeof type];
    return typeof size !== 'number' || (typeof px === 'number' && px >= size * 0.8 && px <= size * 1.3);
  });
  const { version, id, name, art, pair } = theme;
  return {
    // Field by field: whatever else is in it stays behind.
    version,
    id,
    name,
    ...(art && { art }),
    ...(pair && { pair }),
    ...(own && { own }),
    appearance: isDark(page.surfaces.bg) ? 'dark' : 'light',
    values: {
      ...theme.values,
      frame,
      page,
      depth: { frame: depth(frame, isDark(frame.surfaces.bg)), page: depth(page, isDark(page.surfaces.bg)) },
      type: usual ? type : workDensity.type,
    },
  };
}

const KIND = 'theme';
/** Its picture is in the file too, so a file is larger than a theme. */
export const MOST_FILE = 1_000_000;

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
export { base64 };

/** One file with all of a theme in it. */
export async function toFile(theme: Theme, picture: Blob | null): Promise<Blob> {
  const { pair: _, ...sent } = shareable(theme);
  if (!picture && sent.own?.picture) delete (sent.own = { ...sent.own }).picture;
  return new Blob([JSON.stringify({ krnl: KIND, version: 1, theme: sent, ...(picture && { picture: await base64(picture) }) })], { type: 'application/json' });
}
export const fileName = (name: string) => `${name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'theme'}.krnl.json`;

/** A theme from a file, under an id of its own, with its picture beside it. It says why when it will not have it. */
export async function fromFile(file: Blob): Promise<{ theme: Theme; picture: Blob | null }> {
  const no = 'This is not a KRNL OS theme';
  if (file.size > MOST_FILE) throw new Error('This file is too large to be a theme');
  let found: { krnl?: unknown; version?: unknown; theme?: unknown; picture?: unknown } | null;
  try {
    // A minus zero in it becomes a plain one.
    found = JSON.parse(await file.text(), (_, v: unknown) => (v === 0 ? 0 : v)) as typeof found;
  } catch {
    throw new Error(no);
  }
  if (typeof found !== 'object' || found?.krnl !== KIND) throw new Error(no);
  if (found.version !== 1) throw new Error('This theme was made in a newer KRNL OS. Update the app to open it');
  const theme = fromElsewhere(found.theme);
  if (!theme) throw new Error('This theme has something in it that KRNL OS does not take from a file');
  let picture: Blob | null = null;
  if (theme.own?.picture) {
    if (typeof found.picture === 'string' && found.picture.length < MOST.bytes * 1.4) {
      try {
        const plain = bare(Uint8Array.from(atob(found.picture), (c) => c.charCodeAt(0)));
        if (plain && plain.length <= MOST.bytes) picture = new Blob([plain], { type: 'image/jpeg' });
      } catch {
        /* It goes on without its picture. */
      }
    }
    if (!picture) delete (theme.own = { ...theme.own }).picture;
  }
  const { pair: _, ...rest } = theme;
  return { theme: { ...rest, id: newId() }, picture };
}
