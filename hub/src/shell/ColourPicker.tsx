import { memo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent } from 'react';
import { Check } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/Hint';
import { CrumbMark } from '@/components/ui/breadcrumb';
import { Saved, useSaved } from '@/pages/SettingsSection';
import { errorText } from '@/lib/errors';
import { cn } from '@/lib/utils';
import { activeWorld, subscribeTheme } from '@/theme/resolver';
import { tile } from '@/theme/world';
import { PROJECT_COLOURS } from './projectColour';

/** Up to 5 letters or digits, in capitals: what projects.update keeps of a typed key. */
export const cleanKey = (typed: string) =>
  typed
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 5);

/** The colour names the swatches are announced by, in PROJECT_COLOURS' order. */
export const COLOUR_NAMES = ['Indigo', 'Teal', 'Green', 'Purple', 'Blue', 'Olive', 'Magenta', 'Slate'];

/** The theme's own ground, so the colours to choose from stay as they are while the page takes each one on. */
const groundNow = () => activeWorld(null).theme.values.frame.surfaces.bg;

/** A large swatch: the colour as this theme shows it, with the dots of the print in its ink. */
const swatchOf = (colour: string, ground: string) => {
  const { fill, ink } = tile(colour, ground);
  return { '--swatch': fill, '--dot': ink } as CSSProperties;
};

/**
 * The eight project colours of spec 2.4, each shown as the mark it makes. In settings `onChange` saves and returns its
 * promise, and "Saved" shows; in a form it only picks. Typing the name beside it draws nothing here again.
 */
export const ColourPicker = memo(function ColourPicker({
  value,
  onChange,
  why,
  large,
}: {
  value: string;
  onChange: (c: string) => Promise<unknown> | void;
  /** Settings shows this under the group label, once for all eight swatches. */
  why?: string;
  /** Swatches of the colour itself, for a page about one project's name and colour. */
  large?: boolean;
}) {
  const [saved, flash] = useSaved();
  const ground = useSyncExternalStore(subscribeTheme, groundNow);
  const [chosen, setChosen] = useState(value);
  // A new value from outside (the server, or the form) replaces the one picked here.
  const [given, setGiven] = useState(value);
  if (given !== value) {
    setGiven(value);
    setChosen(value);
  }
  // The newest pick. A save that fails after a later pick was made leaves the later pick showing.
  const latest = useRef(0);
  const pick = (c: string) => {
    if (c === chosen.toLowerCase()) return;
    setChosen(c);
    const saving = onChange(c);
    const mine = ++latest.current;
    if (saving instanceof Promise)
      saving.then(
        () => {
          if (mine === latest.current) flash();
        },
        (e: unknown) => {
          if (mine === latest.current) setChosen(value);
          toast.error(errorText(e));
        },
      );
  };
  const at = (PROJECT_COLOURS as readonly string[]).indexOf(chosen.toLowerCase());
  // A radio group is one Tab stop: the chosen swatch (or the first) takes focus, and the arrows move and pick (spec 3.7).
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step || why) return;
    e.preventDefault();
    const next = (Math.max(at, 0) + step + PROJECT_COLOURS.length) % PROJECT_COLOURS.length;
    pick(PROJECT_COLOURS[next]);
    e.currentTarget.querySelectorAll<HTMLElement>('[role=radio]')[next]?.focus();
  };
  return (
    <div className="flex items-center gap-2">
      {!large && <Saved shown={saved} />}
      <div
        role="radiogroup"
        aria-label="Colour"
        onKeyDown={onKeyDown}
        className={large ? 'front-swatches' : 'flex flex-wrap gap-0.5 max-md:grid max-md:grid-cols-4'}
      >
        {PROJECT_COLOURS.map((c, i) => {
          const on = i === at;
          return (
            <Hint key={c} label={why ?? COLOUR_NAMES[i]}>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                role="radio"
                aria-checked={on}
                aria-label={COLOUR_NAMES[i]}
                tabIndex={on || (at < 0 && i === 0) ? 0 : -1}
                disabled={!!why}
                aria-description={why}
                focusableWhenDisabled={!!why}
                className={cn(large ? 'front-swatch' : 'relative', on && !large && 'bg-fill-selected')}
                style={large ? swatchOf(c, ground) : undefined}
                onClick={() => pick(c)}
              >
                {!large && <CrumbMark colour={c} className="size-4" />}
                {on && !large && <Check className="absolute size-2.5 text-background" strokeWidth={3} aria-hidden />}
              </Button>
            </Hint>
          );
        })}
      </div>
    </div>
  );
});
