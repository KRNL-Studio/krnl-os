import { signedOut } from '../../auth/signedOut';
import { Backdrop } from '../../world/backdrop';
import type { Face, Own, Rule, Theme } from '../contract';
import { withLook, type Look } from '../look';
import { activeTheme, show, tell, wearing } from '../resolver';
import { put, WORN, type Sheets } from '../worn';
import { distil } from './css';
import { isOwn } from './own';

/* The style sheets of a made theme. Its rules are put together here from checked parts, so nothing in them is anyone's own text. */

/** Families every computer has something for. Nothing is downloaded. */
export const FACES: Record<Face, { label: string; stack: string }> = {
  geist: { label: 'Geist', stack: "'Geist Variable', ui-sans-serif, system-ui, sans-serif" },
  system: { label: 'System', stack: "system-ui, 'Segoe UI', Roboto, sans-serif" },
  serif: { label: 'Serif', stack: "ui-serif, 'Iowan Old Style', 'Palatino Linotype', Palatino, 'Noto Serif', Georgia, serif" },
  rounded: { label: 'Rounded', stack: "ui-rounded, 'SF Pro Rounded', 'Hiragino Maru Gothic ProN', Nunito, Quicksand, 'Arial Rounded MT Bold', Calibri, 'Geist Variable', sans-serif" },
  mono: { label: 'Mono', stack: "ui-monospace, 'SF Mono', 'Cascadia Mono', 'Segoe UI Mono', Menlo, Consolas, monospace" },
};

/** Never the page itself, a guarded place or anything in one, nor what stands round one, as much of a look is handed down. The panel a
 *  theme is chosen in holds still too. */
const NEVER = ':not(:where(html,[data-guard],[data-guard] *,:has([data-guard]),.side-panel,.side-panel *))';

export function rulesText(rules: readonly Rule[]): string {
  return rules
    .map(({ on, set }) => {
      const body = Object.entries(set).map(([name, value]) => `${name}:${value}`);
      return `:is(${on})${NEVER}{${body.join(';')}}`;
    })
    .join('\n');
}

/** Headlines are set for Geist. How close these letters stand beside its own, how much wider that makes a line, and how wide each
 *  letter is where all are the same. */
const GEIST = { tight: 1, wide: 1, each: 0 };
const HEADLINES: Partial<Record<Face, typeof GEIST>> = { serif: { tight: 0.5, wide: 1.06, each: 0 }, mono: { tight: 1, wide: 1, each: 0.54 } };

function lettersText({ words, titles }: NonNullable<Own['letters']>): string {
  const faces = (sans: Face, title: Face) => {
    const { tight, wide, each } = HEADLINES[title] ?? GEIST;
    return `--font-sans:${FACES[sans].stack}!important;--font-heading:${FACES[title].stack}!important;--font-display:${FACES[title].stack}!important;--title-tight:${tight};--shell-heading-spacing:${-0.045 * tight}em;--title-wide:${wide};--title-each:${each}`;
  };
  return `:root{${faces(words, titles)}}\n[data-guard],.side-panel{${faces('geist', 'geist')};font-family:var(--font-sans)}`;
}

/** Someone's own CSS has its plain part among the rules too. That part stays where the rest is switched off. */
export function sheets(own: Own): Sheets {
  if (!isOwn(own)) return { rules: '', css: '' };
  const { letters, css = '', rules = [] } = own;
  const plain = css ? distil(css).rules : rules;
  return { rules: [letters && lettersText(letters), rulesText(plain)].filter(Boolean).join('\n'), css };
}

/** Puts on what a theme's maker added, or takes off what the last one did. Kept, it is there in the first frame of the next visit. */
function dress({ id, own }: Theme, keep: boolean) {
  const made = sheets(own ?? {});
  put(made);
  if (!keep || signedOut()) return;
  try {
    if (made.rules || made.css) localStorage.setItem(WORN, JSON.stringify({ id, ...made }));
    else localStorage.removeItem(WORN);
  } catch {
    /* Without storage it is worked out on each visit. */
  }
}

wearing.Backdrop = Backdrop;
export { inSmall } from '../../world/backdrop';

/** Puts on what the maker of the chosen theme added, unless another is being tried. */
export function wear() {
  const { chosen, tried } = wearing;
  if (tried || !chosen) return;
  dress(chosen, true);
  // The print waited for what hangs it.
  if (chosen.own?.picture) tell();
}

/** Shows a theme on the app itself without choosing it. With null the chosen one is back, as it was. */
export function tryOn(theme: Theme | null) {
  wearing.tried = theme ?? undefined;
  show();
  const on = theme ?? wearing.chosen;
  if (on) dress(on, !theme);
}
/** It stays on show while the choice of it is on its way. */
export function keepTried() {
  wearing.chosen = wearing.tried ?? wearing.chosen;
}
/** The chosen theme as this person sees it, whatever project is open. */
export const chosenTheme = (look: Look) => withLook(wearing.chosen ?? activeTheme(), look);
